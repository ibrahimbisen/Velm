// The properties panel for the browser client — the desktop's docked inspector, in the DOM.
//
// `crates/vellum-app/src/inspect.rs` is the specification and `crates/vellum-ui/src/{selection,
// properties}.rs` are the layout. This file is the third implementation of the same idea and
// deliberately not a third *derivation* of it: the mixed-value fold, the headline, the
// bounding box and the `size_editable` rule are all decided once, in `PanelModel::derive`,
// and arrive here already folded. Re-deciding any of them in JavaScript would be two answers
// to one question, which is the failure `theme.rs` and `draw::kanban_runs` already exist to
// prevent.
//
// # ⚠ Every control is gated on the export behind it
//
// The browser client is a **viewer**. `docs/08-web.md` §1 says so in as many words —
// *"Browser editing is a later, separately-decided stage"* — and `vellum-web/src/input.rs`
// still opens with *"there is nothing here to select, drag or place."* So on the build this
// file was written against, **not one of the write verbs exists**, and neither does the
// selection they would act on.
//
// That is not a reason to ship a panel that throws. It is the reason every control asks
// `typeof mod.fn === 'function'` first and, when the answer is no, is **drawn disabled with a
// tooltip naming the export that is missing**. CLAUDE.md calls describing a gesture the user
// cannot perform the worst failure in its own list, and `inspect.rs` answers exactly this way
// for the controls `vellum_doc::Style` cannot take: `Applied::Unsupported(&'static str)`, a
// reason rather than a silent no-op. A disabled control with a reason is the house style; an
// absent one teaches nothing and an inert one lies.
//
// The one thing gated to *nothing* is the panel itself: with no `selection_summary` there is
// no selection to describe, so `mountInspector` returns `null` and does not even draw its
// toggle. A switch for a panel that can never fill is the same broken promise one level up.
//
// # What it reads, and what it writes
//
// `crates/vellum-web/src/style.rs` is the wire contract and this file is written against it
// rather than against a shape proposed here. Three exports, all optional at mount:
//
//   selection_summary()       -> the `Summary` JSON. `{}` means *could not answer* -- the
//                                board is not ready, or a frame holds the viewer borrowed --
//                                and is not the same as a selection of nothing, which
//                                carries `count: 0`.
//   style_selection(json)     -> "" when it landed, otherwise the sentence to show
//   transform_selection(json) -> the same
//
// Four readings of a property and the panel has to tell them apart, which is why `Prop`
// carries a `state` word instead of a bare value:
//
//   key absent                        nothing selected has it -- draw no control
//   {"state":"uniform","value":X}     they agree
//   {"state":"unset"}                 they agree and the document says nothing:
//                                     the board default for a fill, auto-fit for a size
//   {"state":"mixed"}                 they disagree -- placeholder, and an edit assigns to all
//
// A colour is `{"hex":"#rrggbb","alpha":0-255}`. An edit is the variant name as the single
// key: `{"fill":{"hex":"#ff0000","alpha":255}}`, `{"fill":null}` to clear, `{"locked":true}`,
// `{"position":{"x":100,"y":40}}`. `Summary::unsupported` names the controls to grey *before*
// they are pressed, which is one better than the desktop can do -- `inspect.rs` can only
// answer at `apply_style` time.
//
// Five more, from `crates/vellum-web/src/caret/panel.rs` and `caret.rs`, for what is *inside*
// an item, each as optional as the three above:
//
//   velm_widget_describe()  -> the lone table, kanban board, mind map or chart as
//                              `caret/model.rs`'s `describe` reads it, the selected link
//                              cards, `null`, or `busy` (keep the last reading)
//   velm_widget_edit(json)  -> one `WidgetEdit`, `{"op":"insert_row","at":2,"scene":7}`;
//                              "" or the reason, like `style_selection`
//   velm_widget_focus(json) -> points the per-field rows at `{"part":{"cell":[1,2]}}`
//   velm_link_mode(mode)    -> `link`, `card` or `large` for the selected cards
//   velm_caret_notice()     -> the caret's last notice, taken: shown as a toast
//
// # The panel is off by default, and it is not drawn for an empty selection
//
// `properties.rs`'s own header carries the user's verdict — *"i dont need this panels i dont
// even understand the purpose of it"* — and returns an empty rect the moment the selection is
// empty. Both halves are matched here: the toggle starts off, and with nothing selected the
// body holds one muted line rather than a column of controls.
//
// ⚠ **That one line is a deliberate deviation and it is the smallest one available.** The
// desktop's panel is reached from a menu, so a menu row that ticks is proof the command ran.
// Here the toggle *is* the whole affordance, and a toggle whose only visible effect is
// nothing is indistinguishable from a broken one. So pressing it with an empty selection says
// `Pick an object on the board` — `properties.rs`'s own `empty_state` string, at forty pixels
// rather than at two hundred and sixty-four.
//
// # It floats; it never takes the board's width
//
// `properties.rs` records the end state it was heading for: *"The proper end state is a
// floating panel over the canvas rather than a docked one that shrinks it. Then the canvas
// rectangle never changes, the camera never needs compensating."* A browser client gets that
// for free — the canvas is `100vw × 100vh` and this is `position: fixed` over it — so the
// camera compensation `properties.rs` warns the next implementer about is not needed and must
// not be added.
//
// It sits **top-right**: `chrome.js` owns the top-left, `#velm-status` owns the bottom-left,
// and the bottom edge is where a thumb rests on a tablet held either way up.
//
// # ⚠ Two things a DOM panel has that an immediate-mode one does not
//
// `properties.rs` rebuilds every control from the model sixty times a second and this cannot:
// a rebuild replaces the `<input>` the reader's fingers are in. Two guards, and both are the
// same bug seen from either end of a gesture.
//
//  - **The rebuild is deferred while focus is inside the panel.** The poll still *reads* the
//    summary every tick — that is what keeps the stamp below honest — and only the DOM write
//    waits. `properties.rs` carries the same note about its own text field: *"the field cannot
//    read straight from the model."*
//  - **A commit is stamped with what it was aimed at.** Committing on blur means the commit
//    can land *after* a tap has already moved the selection, which would write a number typed
//    for one item into another. The field records the selection's identity when it takes
//    focus and drops the edit if it has changed by the time it commits.
//
// # Colours are tokens
//
// Every colour, size and radius below is a `var(--velm-*)` from `web/tokens.css`, the one
// file in web/ that spells a colour, so this panel wears the same island as `chrome.js`'s and
// `tools.js`'s in light and dark and follows the host app's accent. `docs/05` §2 still
// rules: structure is drawn with hairlines and fills, never with boxes inside boxes.

import { ICONS, svg } from './icons.js';

const STYLE_ID = 'velm-inspect-style';
const PANEL_CLASS = 'velm-inspect';

/// The desktop's `vellum_ui::theme::PROPERTIES_WIDTH`, to the pixel. Parity is worth having
/// here for a reason beyond tidiness: the two panels hold the same rows in the same order, so
/// a screenshot of one beside the other is a usable comparison — which `docs/08-web.md` §45
/// records as the instrument the whole port was missing.
const PANEL_WIDTH = 264;

/// How often the selection is re-read, in milliseconds.
///
/// ⚠ **A timer, not `requestAnimationFrame`, and the difference is not stylistic.** A
/// selection changes when a finger lands, which is a handful of times a minute; the camera
/// changes sixty times a second, which is why `chrome.js`'s zoom readout is on rAF and this
/// is not. Polling a JSON-serialising export at frame rate would spend a millisecond of every
/// frame building a string that is byte-identical to the last one — on the one platform whose
/// frame budget `docs/08-web.md` §8 already names as the weakest thing about this port.
///
/// 150ms is under the ~200ms at which a response stops feeling attached to the tap that
/// caused it, and it is 9 wasted string compares a second rather than 60.
const POLL_MS = 150;

/// How long one of the caret's notices stays up: `pictures.js`'s `MESSAGE_MS`, so the two
/// toasts that share a corner also share a pace.
const NOTICE_MS = 4000;

/// The panel currently on the page, so a second `mountInspector` can take the first down.
let mounted = null;

/// Unique enough for `<label for>`, and stable across a rebuild is neither needed nor wanted.
let nextId = 0;

const CSS = `
/* ── The toggle: an island holding one control ──
   One button, drawn as an island with a 32px control inside it: the inset shadows paint the
   island's 4px padding in the island's own colour over the wash, so hover and pressed tint
   only the inner square, at the inner radius, exactly as a button inside chrome.js's islands
   does. */
.velm-inspect-toggle {
  position: fixed;
  top: max(var(--velm-inset), env(safe-area-inset-top));
  right: max(var(--velm-inset), env(safe-area-inset-right));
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
  --velm-inspect-wash: transparent;
  box-shadow:
    inset 0 1px 0 var(--velm-highlight),
    inset 0 0 0 var(--velm-island-pad) var(--velm-float),
    inset 0 0 0 999px var(--velm-inspect-wash),
    0 0 0 1px var(--velm-edge),
    var(--velm-shadow-float);
  color: var(--velm-text-secondary);
  appearance: none;
  -webkit-appearance: none;
  cursor: default;
  transition-property: box-shadow, color;
  transition-duration: var(--velm-duration-fast);
  transition-timing-function: var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-inspect-toggle:hover { --velm-inspect-wash: var(--velm-hover); color: var(--velm-text); }
}
.velm-inspect-toggle:active { --velm-inspect-wash: var(--velm-pressed); }
.velm-inspect-toggle:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }
/* Pressed is the accent tint, which is what it means everywhere else in Velm: *this is on*. */
.velm-inspect-toggle[aria-pressed='true'] { --velm-inspect-wash: var(--velm-selected); color: var(--velm-accent-text); }
.velm-inspect-toggle svg { display: block; width: var(--velm-icon); height: var(--velm-icon); }

/* ── The panel ── */
.velm-inspect {
  position: fixed;
  /* Clear of the toggle, which keeps its own corner: one island and an 8px gap below it. */
  top: calc(max(var(--velm-inset), env(safe-area-inset-top)) + var(--velm-control) + 2 * var(--velm-island-pad) + 8px);
  right: max(var(--velm-inset), env(safe-area-inset-right));
  /* ⚠ Never wider than the window. On a phone a fixed 264 puts a quarter of the panel off
     the right edge, where there is no way to scroll to it — the board scrolls, not the page. */
  width: min(${PANEL_WIDTH}px, calc(100vw - 2 * var(--velm-inset)));
  /* Down to the view island in the bottom-right corner (chrome.js) and no further. */
  max-height: calc(100vh
    - max(var(--velm-inset), env(safe-area-inset-top))
    - max(var(--velm-inset), env(safe-area-inset-bottom))
    - 2 * (var(--velm-control) + 2 * var(--velm-island-pad) + 8px));
  overflow-y: auto;
  /* ⚠ Stops a flick that reaches the end of the panel from carrying on into the page — which
     on iOS is the rubber-band index.html already turns off for the body, arriving by a
     second door. */
  overscroll-behavior: contain;
  scrollbar-width: thin;
  box-sizing: border-box;
  padding: var(--velm-space-2) var(--velm-space-3) var(--velm-space-3);
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-menu);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  -webkit-user-select: none;
  user-select: none;
  animation: velm-inspect-in var(--velm-duration) var(--velm-ease-out);
}
@keyframes velm-inspect-in { from { opacity: 0; translate: 0 -4px; } }

.velm-inspect-head {
  display: flex;
  align-items: center;
  gap: var(--velm-space-2);
  min-height: var(--velm-control);
  padding-bottom: var(--velm-space-2);
  border-bottom: 1px solid var(--velm-border);
}
.velm-inspect-headline {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: var(--velm-weight-semibold);
}

/* A section is a small muted heading and its rows. §2: a hairline where other designs use a
   shadow, and no boxes inside boxes. */
.velm-inspect-section {
  margin-top: var(--velm-space-4);
  margin-bottom: var(--velm-space-1);
  font-size: var(--velm-size-caption);
  font-weight: var(--velm-weight-semibold);
  letter-spacing: var(--velm-tracking-caps);
  text-transform: uppercase;
  color: var(--velm-text-muted);
}

.velm-inspect-row {
  display: flex;
  align-items: center;
  gap: var(--velm-space-2);
  /* A *row* is not a hit target, its control is, and the controls carry their own minimum.
     36 under a finger: sixteen 44px rows would put the position fields below an iPad's fold. */
  min-height: 36px;
}
@media (pointer: fine) {
  .velm-inspect-row { min-height: var(--velm-row); }
}
.velm-inspect-label {
  /* Keeps its whole word: a lone number field used to squeeze "Rotation" to "Rotati…". */
  flex: 1 0 auto;
  max-width: 60%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--velm-text-muted);
}
.velm-inspect-control { flex: none; display: inline-flex; align-items: center; gap: 6px; }
/* A row whose control is one number field (numberField wraps the input in a .velm-inspect-cell),
   perhaps with a button beside it: the field takes the right-hand column, the same width on
   every such row, and shrinks before the label does — at the panel's 264px a longer label
   (Header columns, Column width) used to push the field past the panel's edge. */
.velm-inspect-row > .velm-inspect-control:has(> .velm-inspect-cell > .velm-inspect-num) { flex: 0 1 58%; min-width: 0; }
.velm-inspect-control > .velm-inspect-cell { flex: 1 1 auto; min-width: 0; }
.velm-inspect-cell > .velm-inspect-num { min-width: 0; }

/* *Mixed*, where a multi-selection disagrees. The word is what properties.rs puts here and it
   is the honest one. */
.velm-inspect-mixed {
  font: var(--velm-size-caption)/1.4 var(--velm-font-mono);
  color: var(--velm-text-muted);
}

/* ── Controls: filled, borderless, Open Bot Code's field ── */
.velm-inspect-btn {
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--velm-space-1);
  min-width: var(--velm-control);
  height: var(--velm-control);
  padding: 0 var(--velm-space-2);
  margin: 0;
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text-secondary);
  font: inherit;
  cursor: default;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out),
    color var(--velm-duration-fast) var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-inspect-btn:hover:not([disabled]) { background: var(--velm-pressed); color: var(--velm-text); }
}
.velm-inspect-btn:active:not([disabled]) { background: var(--velm-pressed); }
.velm-inspect-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-inspect-btn[disabled] { color: var(--velm-text-dim); background: transparent; box-shadow: inset 0 0 0 1px var(--velm-border); }
.velm-inspect-btn[aria-pressed='true'] { background: var(--velm-selected); color: var(--velm-accent-text); }
.velm-inspect-btn svg { display: block; width: var(--velm-icon-sm); height: var(--velm-icon-sm); }

/* The lock, in the header, where properties.rs puts it: quiet until it is on. */
.velm-inspect-head .velm-inspect-btn { background: transparent; padding: 0; }
@media (hover: hover) {
  .velm-inspect-head .velm-inspect-btn:hover:not([disabled]) { background: var(--velm-hover); }
}
.velm-inspect-head .velm-inspect-btn[aria-pressed='true'] { background: var(--velm-selected); }

/* Segmented: alignment's three buttons in one well, the chosen one raised — one choice. */
.velm-inspect-seg {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
}
.velm-inspect-seg .velm-inspect-btn {
  min-width: 30px;
  height: calc(var(--velm-control) - 4px);
  padding: 0;
  border-radius: var(--velm-radius-xs);
  background: transparent;
}
@media (hover: hover) {
  .velm-inspect-seg .velm-inspect-btn:hover:not([disabled]) { background: var(--velm-hover); }
}
.velm-inspect-seg .velm-inspect-btn[aria-pressed='true'] {
  background: var(--velm-surface-raised);
  color: var(--velm-accent-text);
  box-shadow: 0 0 0 1px var(--velm-border), var(--velm-shadow-card);
}

.velm-inspect-num {
  box-sizing: border-box;
  width: 100%;
  height: var(--velm-control);
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text);
  /* §3: monospace for anything numeric, tabular figures so a board coordinate's five digits
     do not make the field breathe as they change. */
  font: var(--velm-size-meta)/1.4 var(--velm-font-mono);
  font-variant-numeric: tabular-nums;
  -webkit-user-select: text;
  user-select: text;
  transition: box-shadow var(--velm-duration-fast) var(--velm-ease-out);
}
@media (hover: hover) {
  .velm-inspect-num:hover:not([disabled]):not(:focus) { box-shadow: inset 0 0 0 1px var(--velm-border-strong); }
}
.velm-inspect-num:focus { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-inspect-num[disabled] { color: var(--velm-text-dim); background: transparent; box-shadow: inset 0 0 0 1px var(--velm-border); }
/* The spinners are 20px of hit target aimed at a value that changes by one world unit. A
   finger cannot use them and a mouse has the keyboard; the width they cost is the field's. */
.velm-inspect-num::-webkit-outer-spin-button,
.velm-inspect-num::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.velm-inspect-num { -moz-appearance: textfield; }

.velm-inspect-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px var(--velm-space-2);
  margin-top: var(--velm-space-1);
}
.velm-inspect-cell { display: flex; align-items: center; gap: 6px; }
.velm-inspect-cell label {
  flex: none;
  width: 1.6ch;
  color: var(--velm-text-muted);
  font: var(--velm-size-meta)/1.4 var(--velm-font-mono);
}

/* A colour is shown as the swatch itself — the whole content of the choice, which is the
   argument feedback 24 makes for the accent picker's rows. */
.velm-inspect-swatch {
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  width: 44px;
  height: var(--velm-control);
  padding: 0;
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  cursor: default;
  touch-action: manipulation;
}
.velm-inspect-swatch::-webkit-color-swatch-wrapper { padding: 4px; }
.velm-inspect-swatch::-webkit-color-swatch {
  border: 0;
  border-radius: var(--velm-radius-xs);
  box-shadow: inset 0 0 0 1px var(--velm-border-strong);
}
.velm-inspect-swatch::-moz-color-swatch { border: 0; border-radius: var(--velm-radius-xs); }
.velm-inspect-swatch:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-inspect-swatch[disabled] { opacity: .5; }

.velm-inspect-range {
  width: 108px;
  /* The thumb is the target and it is already ~28px on every platform; the track is not. */
  height: var(--velm-control);
  margin: 0;
  touch-action: manipulation;
  accent-color: var(--velm-accent);
}
.velm-inspect-range:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; border-radius: var(--velm-radius-xs); }
.velm-inspect-range[disabled] { opacity: .5; }
.velm-inspect-readout {
  flex: none;
  min-width: 4ch;
  text-align: right;
  font: var(--velm-size-meta)/1.4 var(--velm-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--velm-text-muted);
}

.velm-inspect-select {
  box-sizing: border-box;
  max-width: 132px;
  height: var(--velm-control);
  padding: 0 var(--velm-space-1) 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text);
  font: inherit;
  touch-action: manipulation;
}
.velm-inspect-select[disabled] { color: var(--velm-text-dim); background: transparent; box-shadow: inset 0 0 0 1px var(--velm-border); }
.velm-inspect-select:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; }

.velm-inspect-url {
  display: block;
  margin: 2px 0 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: var(--velm-size-meta)/1.4 var(--velm-font-mono);
  color: var(--velm-text-muted);
  -webkit-user-select: text;
  user-select: text;
}

.velm-inspect-empty { padding: var(--velm-space-2) 0 2px; color: var(--velm-text-muted); }

/* Why an edit did not land. inspect.rs answers Applied::Unsupported(reason) rather than
   dropping a control's edit, and a reason nobody is shown is a reason nobody has. */
.velm-inspect-note {
  margin-top: var(--velm-space-3);
  padding: var(--velm-space-2) var(--velm-space-3);
  border-radius: var(--velm-radius-sm);
  background: var(--velm-warning-soft);
  font-size: var(--velm-size-meta);
  color: var(--velm-warning-text);
}

/* ── The structured widgets' rows (tableSection and its siblings) and the caret's notice ── */
/* A one-line text field: .velm-inspect-num's well, in the reading face. */
.velm-inspect-text {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: var(--velm-control);
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text);
  font: inherit;
  -webkit-user-select: text;
  user-select: text;
  transition: box-shadow var(--velm-duration-fast) var(--velm-ease-out);
}
.velm-inspect-text::placeholder,
.velm-inspect-num::placeholder { color: var(--velm-text-dim); }
@media (hover: hover) {
  .velm-inspect-text:hover:not([disabled]):not(:focus) { box-shadow: inset 0 0 0 1px var(--velm-border-strong); }
}
.velm-inspect-text:focus { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-inspect-text[disabled] { color: var(--velm-text-dim); background: transparent; box-shadow: inset 0 0 0 1px var(--velm-border); }

/* A row whose control takes the rest of the width: a text field or a picker. */
.velm-inspect-row > .velm-inspect-control.velm-inspect-grow { flex: 1 1 auto; min-width: 0; }
.velm-inspect-row:has(> .velm-inspect-grow) > .velm-inspect-label { flex: 0 0 auto; max-width: 45%; }
.velm-inspect-grow > .velm-inspect-select { flex: 1 1 auto; width: 100%; max-width: none; min-width: 0; }

/* Words on a segmented control rather than icons: Row, Card, Large. */
.velm-inspect-seg-text .velm-inspect-btn { min-width: 0; padding: 0 var(--velm-space-2); }

.velm-inspect-btn.velm-inspect-bold { font-weight: var(--velm-weight-semibold); }
.velm-inspect-btn.velm-inspect-italic { font-style: italic; }

/* Buttons under a section, wrapping on a narrow panel. */
.velm-inspect-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: var(--velm-space-1) 0; }

/* One kanban column: its line of controls, then its count and limit. */
.velm-inspect-block { padding: var(--velm-space-1) 0; border-bottom: 1px solid var(--velm-border); }
.velm-inspect-item { display: flex; align-items: center; gap: 6px; min-height: 36px; }
@media (pointer: fine) {
  .velm-inspect-item { min-height: var(--velm-row); }
}
.velm-inspect-item > .velm-inspect-text { flex: 1 1 auto; }
.velm-inspect-item > .velm-inspect-label { flex: 0 0 auto; margin-left: auto; }
.velm-inspect-item > .velm-inspect-num { flex: 0 1 64px; width: 64px; }
.velm-inspect-readout.velm-inspect-over { color: var(--velm-warning-text); }

.velm-inspect-hint { padding: 2px 0; font-size: var(--velm-size-meta); color: var(--velm-text-muted); }

/* A chart's numbers, as the grid they are; it scrolls sideways when there are many series. */
.velm-inspect-data {
  overflow-x: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.velm-inspect-data-grid { display: grid; gap: 4px; align-items: center; margin: var(--velm-space-1) 0; }
.velm-inspect-data-grid > .velm-inspect-num,
.velm-inspect-data-grid > .velm-inspect-text { width: 100%; min-width: 0; }
.velm-inspect-data-corner { font-size: var(--velm-size-caption); color: var(--velm-text-muted); }
.velm-inspect-data-tool { display: flex; justify-content: center; }
.velm-inspect-data-grid .velm-inspect-btn { min-width: 0; width: var(--velm-control); padding: 0; }

/* The caret's passing notices — a branch folded, a last column kept. status.js's toast, to
   the pixel, as pictures.js's is: one message surface, wherever the words come from. */
.velm-inspect-toast {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  bottom: max(var(--velm-inset), env(safe-area-inset-bottom));
  z-index: var(--velm-layer-toast);
  max-width: min(480px, calc(100vw - 2 * var(--velm-inset)));
  box-sizing: border-box;
  padding: var(--velm-space-2) var(--velm-space-4);
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-menu);
  animation: velm-inspect-toast-in var(--velm-duration) var(--velm-ease-out);
  pointer-events: none;
  -webkit-user-select: none;
  user-select: none;
}
@keyframes velm-inspect-toast-in { from { opacity: 0; translate: 0 6px; } }
.velm-inspect-toast[hidden] { display: none; }
`;

// The icons are `vellum_ui::icon`'s, through the generated `icons.js` — see
// `crates/vellum-ui/examples/web-icons.rs`. Two are **not** in that table and are drawn here:
// the panel toggle and the open-in-a-new-tab arrow have no counterpart on the Mac, because
// the Mac has no side panel to toggle and no browser to hand a link to. They stay 20-grid
// line drawings so the row they sit in is drawn by one hand.
//
// None is accented: in Velm the accent means *selection* or *the active thing*, which is what
// `aria-pressed` already colours below.
const ICON_PANEL = 'M3.5 4.5h13v11h-13zM12 4.5v11';
const ICON_OPEN = 'M10.5 4.5H15.5V9.5M15.5 4.5L9 11M13 11.5v4h-9v-9h4';

// Four more, for the structured widgets' rows: the four ways a card, a column, an idea or a
// row is moved, and nothing else. `icons.js`'s `prev`/`next` are a list's chevrons and its
// `plus` is the zoom glass, so neither reads as *move this there*; these are the same 20-grid
// strokes, so a row of them is drawn by one hand.
const ICON_UP = 'M6 12L10 8L14 12';
const ICON_DOWN = 'M6 8L10 12L14 8';
const ICON_LEFT = 'M12 6L8 10L12 14';
const ICON_RIGHT = 'M8 6L12 10L8 14';

// `svg` comes from `icons.js` and takes either a generated subpath list or one of the two
// legacy path strings above. `innerHTML` is used for its answer and for nothing else in this
// file: the argument is always a module-level constant, never a value that has been anywhere
// near a board. Everything a document supplies — a headline, a URL, a family name, a reason —
// goes in through `textContent`.

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.append(style);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------------------
// Reading a Field
//
// `vellum_ui::Field<T>` is three states and the encoding keeps all three, because two of
// them are only distinguishable by name. `fill` is the case that decides the shape:
// `Uniform(None)` is **no fill** — a choice a shape can make and a sticky cannot — and
// `Absent` is *nothing here has a fill at all*. Any encoding that spells both `null` folds a
// visible control into a missing one, which is how a shape loses the ability to have no fill.
// ---------------------------------------------------------------------------------------

/** Whether nothing in the selection carries the property. The control is not drawn. */
function isAbsent(field) {
  return !field || field.state === 'absent' || field.state === undefined;
}

/** Whether the selection disagrees. The control shows a placeholder and an edit assigns to all. */
function isMixed(field) {
  return Boolean(field) && field.state === 'mixed';
}

/**
 * Whether the selection agrees and the document says nothing.
 *
 * ⚠ **The state that is easiest to lose, and losing it costs a control.** `style.rs` spells
 * out what it means per property: for a fill it is *the board's default*, which `Style::fill`
 * keeps distinct from a transparent colour on purpose; for a font size it is **auto-fit** —
 * Miro's `fs: 0`, which is what every sticky on the reference board carries. Folding it into
 * absent hides the only control that can turn auto-fit off; folding it into uniform invents a
 * value the document does not hold.
 */
function isUnset(field) {
  return Boolean(field) && field.state === 'unset';
}

/**
 * The uniform value, or `fallback` when the field is mixed or absent.
 *
 * `vellum_ui::Field::or`, verbatim, including the half that matters: **editing from that
 * fallback still assigns to the whole selection**, which is Miro's behaviour and the reason
 * a mixed control is drawn live rather than disabled.
 */
function valueOr(field, fallback) {
  if (!field || field.state !== 'uniform') return fallback;
  return field.value === undefined ? fallback : field.value;
}

// ---------------------------------------------------------------------------------------
// The headline
//
// `Summary` carries `kinds` — `ItemKind::tag` values — rather than a composed sentence, and
// `style.rs` gives the reason: pluralising English in Rust so that a panel which also has to
// print the word *objects* can use it is work that produces a worse result in both places.
// The nouns are `vellum_ui::ItemFacet::noun`'s, so the two panels name a thing alike.
// ---------------------------------------------------------------------------------------

const NOUNS = {
  sticky: 'Sticky note',
  text: 'Text',
  ink: 'Drawing',
  image: 'Image',
  link_preview: 'Link',
  embed: 'Link',
  connector: 'Connector',
  frame: 'Frame',
  shape: 'Shape',
  table: 'Table',
  chart: 'Chart',
  mindmap: 'Mind map',
  kanban: 'Kanban board',
  group: 'Group',
  document: 'Document',
  agent: 'Agent',
  file_tree: 'File tree',
  agent_note: 'Note',
  browser: 'Browser',
};

/** English plurals for the nouns above. None is irregular, so a suffix rule is enough. */
function plural(noun) {
  return /(s|ch|x)$/.test(noun) ? noun + 'es' : noun + 's';
}

function headlineOf(model) {
  const count = model.count || 0;
  if (!count) return 'Nothing selected';
  const kinds = Array.isArray(model.kinds) ? model.kinds : [];
  // An unknown tag falls back to the tag itself rather than to "object": a board holding a
  // kind this build has never heard of should say what it is, not refuse to name it.
  const nouns = kinds.map((tag) => NOUNS[tag] || String(tag));
  if (count === 1) return nouns[0] || 'Object';
  if (nouns.length === 1) return count + ' ' + plural(nouns[0]).toLowerCase();
  return count + ' objects';
}

// ---------------------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------------------

function clampByte(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return 0;
  return Math.min(255, Math.max(0, v));
}

/**
 * The wire's `{hex, alpha}` as the `#rrggbb` an `<input type="color">` takes.
 *
 * Three-digit shorthand is doubled, which is the CSS rule and what `Colour::to_doc` accepts
 * inbound. A colour the picker cannot show is black rather than a throw: this runs inside a
 * render, and a malformed byte on a board must not cost the reader the whole panel.
 */
function swatchHex(colour) {
  const digits = String((colour && colour.hex) || '').replace('#', '');
  if (!/^[0-9a-fA-F]+$/.test(digits)) return '#000000';
  if (digits.length === 3) {
    return '#' + digits[0] + digits[0] + digits[1] + digits[1] + digits[2] + digits[2];
  }
  if (digits.length >= 6) return '#' + digits.slice(0, 6).toLowerCase();
  return '#000000';
}

/**
 * `#rrggbb` back to the wire's `{hex, alpha}`, **carrying the alpha it had**.
 *
 * ⚠ `<input type="color">` has no alpha channel — it is the one thing it cannot express, and
 * a colour picked through it is opaque. Writing `a: 255` would silently make every
 * translucent fill on the board opaque the first time somebody nudged its hue, which is a
 * data-loss gesture disguised as a colour change. So the byte is taken from the value that
 * was there and the *transparency* stays where the user can see it: the Opacity row.
 *
 * This is the same split `context_bar` settled in feedback 41 from the other side — one
 * property, one control — rather than two alphas that disagree the moment either is used.
 */
function colourFrom(hex, alpha) {
  return {
    hex: swatchHex({ hex }),
    alpha: alpha === undefined || alpha === null ? 255 : clampByte(alpha),
  };
}

// ---------------------------------------------------------------------------------------
// Rows and controls
// ---------------------------------------------------------------------------------------

function section(parent, title) {
  parent.append(el('div', 'velm-inspect-section', title));
}

/** A labelled row. The label is a `<label>` so a tap on the words reaches the control. */
function row(parent, label, controlId) {
  const line = el('div', 'velm-inspect-row');
  const text = el('label', 'velm-inspect-label', label);
  if (controlId) text.htmlFor = controlId;
  const control = el('div', 'velm-inspect-control');
  line.append(text, control);
  parent.append(line);
  return control;
}

function mixedTag(parent) {
  // A word rather than a dash. `properties.rs` draws `mixed_placeholder` here for the same
  // reason: two dashes read as *nothing*, and nothing is what `Absent` means one row over.
  parent.append(el('span', 'velm-inspect-mixed', 'Mixed'));
}

/**
 * Disables a control and says why, in one place.
 *
 * ⚠ **This is the file's whole posture towards a missing export.** `inspect.rs` answers an
 * edit the document cannot take with `Applied::Unsupported(&'static str)` — a sentence, not
 * a silence — and `menu.rs` greys a command with the reason on its tooltip. The alternative,
 * drawing the control and letting the press throw, is the shape CLAUDE.md names as the worst
 * failure in its list: a gesture the user cannot perform, described as though they can.
 */
function refuse(node, why) {
  node.disabled = true;
  node.title = why;
  return node;
}

/** The sentence a control carries when the module has no verb behind it. */
function missing(fn) {
  return 'This build cannot change it: the viewer does not export ' + fn + '() yet';
}

function iconButton(label, hint, path) {
  const node = el('button', 'velm-inspect-btn');
  node.type = 'button';
  node.setAttribute('aria-label', label);
  node.title = hint;
  node.innerHTML = svg(path);
  return node;
}

/**
 * What a selection *is*, cheaply enough to compare.
 *
 * Used for one thing only: deciding whether the selection a field was typed into is still the
 * selection when that field commits. Committing on blur means the commit can land *after* a
 * tap has already moved the selection, and without this the number typed for one object would
 * be written into another.
 *
 * ⚠ **The summary carries no item id, so this is an approximation** — count, kinds, and where
 * the selection is. Two objects of the same kind at the same coordinates would read alike,
 * which on a board is the case where applying the edit to either is the same edit. It fails
 * *safe*: an unrelated change to the same numbers drops an edit and says so, where the
 * opposite mistake writes it somewhere nobody looked. **One `single_id: Option<String>` on
 * `Summary` would make it exact**, and the branch to use it is already here.
 */
function stampOf(model) {
  if (!model || !model.count) return 'none';
  if (model.single_id !== undefined && model.single_id !== null) return 'id:' + model.single_id;
  const at = (prop) => {
    if (!prop) return '';
    return prop.state === 'uniform' ? String(prop.value) : prop.state;
  };
  return [
    model.count,
    (Array.isArray(model.kinds) ? model.kinds : []).join(','),
    at(model.x), at(model.y), at(model.w), at(model.h),
  ].join('|');
}

/**
 * One decimal, and no trailing zero. `properties.rs` uses `max_decimals(1)`.
 *
 * ⚠ **An empty value stays empty, and that guard is the whole of it.** `Number('')` is `0`
 * and `0` is finite, so without the first line a field with no number to show — a Mixed X, a
 * Mixed border width, an auto-fitted font size — renders as `0`. That is not a blank field,
 * it is the panel *stating a value the item has not got*, and typing over it looks like a
 * correction rather than the first number anybody entered. Found by a fixture, not by
 * reading: every one of those paths passes `''` and every one of them drew a zero.
 */
function num1(value) {
  if (value === '' || value === null || value === undefined) return '';
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n * 10) / 10);
}

/**
 * A typed number, in world units.
 *
 * ⚠ **It commits on blur and on Enter, and on nothing else.** An `input` listener would make
 * typing `100` pass through `1` and then `10` — three edits, two of which move the item
 * somewhere the user never asked for, and on a document with undo that is three undo steps
 * for one number. `properties.rs` gets this for free from `DragValue`, which only reports
 * `changed()` when a drag or an edit finishes; a DOM field has to be told.
 *
 * Escape puts the field back to what it was showing and gives up focus, which is what Escape
 * does everywhere else in Velm — `actions.rs`'s Escape ladder is *undo less than the rung
 * above*, and abandoning a half-typed number is the smallest rung there is.
 */
function numberField(ctx, parent, spec) {
  const id = 'velm-i-' + (nextId += 1);
  const cell = el('div', 'velm-inspect-cell');
  const label = el('label', null, spec.label);
  label.htmlFor = id;
  const input = el('input', 'velm-inspect-num');
  input.type = 'number';
  input.id = id;
  // A numeric keyboard on a tablet rather than the full alphabet.
  //
  // ⚠ **It does not solve the minus sign, and saying so is the point.** iOS's decimal keypad
  // has no `-` key, and neither does its plain numeric one, so a *negative* board coordinate
  // cannot be typed on the tablet this port exists for. `inputMode: 'text'` would offer one
  // and would take the numeric keypad away from every other number in the panel, which is
  // the worse trade for a board whose coordinates are mostly positive. Recorded as a known
  // gap rather than fixed by guessing: the honest fix is a sign toggle beside the field, and
  // that is a decision about the layout rather than a line here.
  input.inputMode = 'decimal';
  input.step = 'any';
  input.setAttribute('aria-label', spec.aria || spec.label);

  let shown = spec.value;
  input.value = num1(shown);

  if (!spec.enabled) {
    refuse(input, spec.why);
  } else {
    // Taken at focus rather than read at commit: the poll keeps reading the summary while a
    // field is focused (only the *rebuild* waits), so by the time blur fires the model may
    // already describe a different selection. Comparing the two is what stops a number typed
    // for one item landing in another.
    let focusStamp = null;
    input.addEventListener('focus', () => {
      focusStamp = ctx.stampNow();
    });
    const revert = () => {
      input.value = num1(shown);
    };
    const commit = () => {
      const typed = input.value.trim();
      if (typed === '') return revert();
      // ⚠ **Untouched is compared as text, against what the field was showing.** The field
      // shows `num1(shown)` — one decimal — so a value of 100.25 is drawn as `100.3`, and a
      // blur that changed nothing used to read that back as 100.3 ≠ 100.25 and commit it: a
      // click into X and out again moved the item by a twentieth of a unit and spent an undo
      // step on it. Only a field somebody typed into may commit.
      if (typed === num1(shown)) return;
      const next = Number(typed);
      if (!Number.isFinite(next)) return revert();
      if (next === shown) return;
      if (focusStamp !== null && focusStamp !== ctx.stampNow()) {
        // The selection moved out from under the field between the keystroke and the commit.
        // Dropping the edit is the only safe answer: applying it would write a number aimed
        // at one object into whatever is selected now.
        ctx.note('The selection changed before that number was committed, so it was not applied.');
        return revert();
      }
      shown = next;
      spec.commit(next);
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        // Not followed by a blur: someone filling in X and then Y wants the second field,
        // and taking focus away costs them the tab that gets there.
        event.preventDefault();
        commit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        revert();
        input.blur();
      }
      // ⚠ Everything else is deliberately left alone and **not** stopped from propagating.
      // `chrome.js`'s own key handler already returns early for an INPUT target, so `+`, `-`
      // and `0` typed here do not zoom the board. Swallowing keys as well would be a second
      // answer to a question that already has one.
    });
  }

  cell.append(label, input);
  parent.append(cell);
  return input;
}

/**
 * A slider that emits when it is let go.
 *
 * ⚠ The DOM already draws this line exactly where it needs to be: `input` fires on every
 * pixel of a drag and `change` fires when the pointer comes up. Listening to `input` would
 * be an edit per frame of the gesture — sixty CRDT writes and sixty undo steps for one
 * opacity — which is the failure `apply_link_fetches` and the sidecar's synchronous write
 * have each cost this project once already. The readout still follows the thumb, because a
 * slider with no number moving is a slider you cannot aim.
 */
function rangeControl(ctx, parent, spec) {
  const id = 'velm-i-' + (nextId += 1);
  const input = el('input', 'velm-inspect-range');
  input.type = 'range';
  input.id = id;
  input.min = String(spec.min);
  input.max = String(spec.max);
  input.step = String(spec.step === undefined ? 1 : spec.step);
  input.value = String(spec.value);
  input.setAttribute('aria-label', spec.aria || spec.label);
  const readout = el('span', 'velm-inspect-readout', spec.format(spec.value));

  if (!spec.enabled) {
    refuse(input, spec.why);
  } else {
    input.addEventListener('input', () => {
      readout.textContent = spec.format(Number(input.value));
    });
    input.addEventListener('change', () => {
      spec.commit(Number(input.value));
    });
  }

  parent.append(input, readout);
  return id;
}

/**
 * A colour swatch.
 *
 * Emits on `change`, never on `input`, for `rangeControl`'s reason: a native picker fires
 * `input` continuously while a finger is on the colour wheel.
 */
function colorControl(ctx, parent, spec) {
  const id = 'velm-i-' + (nextId += 1);
  const input = el('input', 'velm-inspect-swatch');
  input.type = 'color';
  input.id = id;
  input.value = swatchHex(spec.value);
  input.setAttribute('aria-label', spec.aria || spec.label);
  // Named on the control itself rather than left to be discovered: the swatch cannot show
  // alpha, so a reader who has just set a fill to 40% and sees an opaque square deserves the
  // sentence rather than the doubt.
  input.title = spec.why || 'Hue only. Transparency is the Opacity row.';

  if (!spec.enabled) {
    refuse(input, spec.why);
  } else {
    input.addEventListener('change', () => {
      spec.commit(colourFrom(input.value, spec.alpha));
    });
  }

  parent.append(input);
  return id;
}

/** Three joined buttons over one choice: alignment, and nothing else today. */
function segmented(ctx, parent, spec) {
  const group = el('div', 'velm-inspect-seg');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', spec.aria);
  for (const option of spec.options) {
    const button = iconButton(option.label, option.label, option.icon);
    // `aria-pressed` rather than a class: it is what a screen reader reads and what the
    // stylesheet already colours, so the accent and the announcement cannot disagree.
    button.setAttribute('aria-pressed', String(option.value === spec.value));
    if (!spec.enabled) {
      refuse(button, spec.why);
    } else {
      button.addEventListener('click', () => spec.commit(option.value));
    }
    group.append(button);
  }
  parent.append(group);
  return group;
}

// ---------------------------------------------------------------------------------------
// The sections, in the desktop's order
//
// `properties.rs` draws header, Appearance, Typography, Connector, Link, agents, Arrange,
// Position and size. Connector, the agent family, Arrange, and the four typography controls
// the document cannot take (weight, vertical alignment, line height, dash) are **not built
// here** — see the module list in the report and `docs/08-web.md`. Nothing is stubbed: a row
// that is not built is not drawn, which is the honest state, and a row that is built is
// live or says why it is not.
// ---------------------------------------------------------------------------------------

const ALIGN_OPTIONS = [
  { value: 'left', label: 'Align left', icon: ICONS.textAlignLeft },
  { value: 'center', label: 'Align centre', icon: ICONS.textAlignCenter },
  { value: 'right', label: 'Align right', icon: ICONS.textAlignRight },
];

/**
 * The controls this selection may show greyed, and the sentence to put on each.
 *
 * ⚠ **The summary decides this, not the panel**, and that is worth more than it looks:
 * `style.rs` reports `unsupported` beside the properties themselves, so a control the
 * document cannot honour is grey **before** it is pressed rather than apologetic after. The
 * desktop can only answer at `apply_style` time, which is why `inspect.rs` has an
 * `Applied::Unsupported` at all. Here both are wired: this greys it in advance, and a
 * refusal that still comes back is shown in the note.
 */
function blockedControls(model) {
  const map = new Map();
  const list = Array.isArray(model.unsupported) ? model.unsupported : [];
  for (const entry of list) {
    if (entry && typeof entry.control === 'string') map.set(entry.control, String(entry.why || ''));
  }
  return map;
}

/** Whether a control may be pressed, and the sentence if not. */
function gate(ctx, control, verb) {
  const blocked = ctx.blocked.get(control);
  if (blocked) return { enabled: false, why: blocked };
  const has = verb === 'style' ? ctx.canStyle : ctx.canTransform;
  return has
    ? { enabled: true, why: null }
    : { enabled: false, why: missing(verb === 'style' ? 'style_selection' : 'transform_selection') };
}

/**
 * One colour row: the swatch, and what the three non-uniform readings say beside it.
 *
 * Shared by Fill and Border because the two differ in one word and one wire key, and a
 * second copy of this is a second place for `unset` to be got wrong.
 */
function colourRow(ctx, body, spec) {
  const prop = spec.prop;
  const control = row(body, spec.label);
  const can = gate(ctx, spec.control, 'style');
  const colour = prop.state === 'uniform' ? prop.value : null;

  colorControl(ctx, control, {
    label: spec.label,
    value: colour || { hex: '#ffffff' },
    alpha: colour ? colour.alpha : 255,
    enabled: can.enabled,
    why: can.why,
    commit: (next) => ctx.style({ [spec.control]: next }),
  });

  if (isMixed(prop)) {
    mixedTag(control);
  } else if (isUnset(prop)) {
    // The document says nothing, which for a fill or a stroke is *the board's default* --
    // `style.rs` is explicit that this is not the same as a transparent colour. Saying
    // "Default" is the only reading that does not invent a value.
    control.append(el('span', 'velm-inspect-mixed', 'Default'));
  } else {
    const clear = el('button', 'velm-inspect-btn', 'Default');
    clear.type = 'button';
    clear.title = 'Put it back to the board default';
    if (!can.enabled) {
      refuse(clear, can.why);
    } else {
      // `null` is the clear verb. What clearing *means* is decided per item by the Rust,
      // because it depends on where that kind keeps the property.
      clear.addEventListener('click', () => ctx.style({ [spec.control]: null }));
    }
    control.append(clear);
  }
}

function appearanceSection(ctx, body, model) {
  // A key that is not there is the fourth reading: nothing selected carries the property, so
  // no control is drawn. `'fill' in summary` is the whole test, which is why these are plain
  // truthiness checks and not a `Field` state comparison.
  if (!model.fill && !model.stroke && !model.stroke_width && !model.opacity) return;

  section(body, 'Appearance');

  if (model.fill) {
    colourRow(ctx, body, { label: 'Fill', control: 'fill', prop: model.fill });
  }
  if (model.stroke) {
    colourRow(ctx, body, { label: 'Border', control: 'stroke', prop: model.stroke });
  }

  if (model.stroke_width) {
    const control = row(body, 'Border width');
    const can = gate(ctx, 'stroke_width', 'style');
    numberField(ctx, control, {
      label: '',
      aria: 'Border width in world units',
      value: model.stroke_width.state === 'uniform' ? model.stroke_width.value : '',
      enabled: can.enabled,
      why: can.why,
      commit: (next) => ctx.style({ stroke_width: next }),
    });
    if (isMixed(model.stroke_width)) mixedTag(control);
  }

  if (model.opacity) {
    // Present only when the fill is not the whole item -- the sticky rule, decided in the
    // Rust: a note *is* its colour and its own swatch already carries the alpha, so a second
    // control beside it would be two ways to say one thing. Feedback 41 settled it there.
    const control = row(body, 'Opacity');
    const can = gate(ctx, 'opacity', 'style');
    const current = model.opacity.state === 'uniform' ? model.opacity.value : 1;
    rangeControl(ctx, control, {
      label: 'Opacity',
      aria: 'Opacity, percent',
      min: 0,
      max: 100,
      step: 1,
      value: Math.round(current * 100),
      format: (v) => v + '%',
      enabled: can.enabled,
      why: can.why,
      // Shown as a percentage and sent as a fraction: the wire is 0-1 and everything else in
      // this interface is percent.
      commit: (next) => ctx.style({ opacity: next / 100 }),
    });
    if (isMixed(model.opacity)) mixedTag(control);
  }
}

function textSection(ctx, body, model) {
  if (!model.text_color && !model.font_size && !model.align) return;

  section(body, 'Text');

  if (model.text_color) {
    const control = row(body, 'Colour');
    const can = gate(ctx, 'text_color', 'style');
    const colour = model.text_color.state === 'uniform' ? model.text_color.value : null;
    colorControl(ctx, control, {
      label: 'Text colour',
      value: colour || { hex: '#22282c' },
      alpha: colour ? colour.alpha : 255,
      enabled: can.enabled,
      why: can.why,
      commit: (next) => ctx.style({ text_color: next }),
    });
    if (isMixed(model.text_color)) mixedTag(control);
  }

  if (model.font_size) {
    const control = row(body, 'Size');
    const can = gate(ctx, 'font_size', 'style');
    // `unset` is auto-fit -- Miro's `fs: 0`, and what every sticky on the reference board
    // carries. An empty field with an Auto placeholder says that; standing a number in for it
    // would show a size the item has not got, and typing over that number would turn auto-fit
    // off without the user having asked.
    const auto = isUnset(model.font_size);
    const field = numberField(ctx, control, {
      label: '',
      aria: 'Font size in world units',
      value: model.font_size.state === 'uniform' ? model.font_size.value : '',
      enabled: can.enabled,
      why: can.why,
      commit: (next) => ctx.style({ font_size: next }),
    });
    if (auto) field.placeholder = 'Auto';
    if (isMixed(model.font_size)) {
      mixedTag(control);
    } else if (!auto) {
      const clear = el('button', 'velm-inspect-btn', 'Auto');
      clear.type = 'button';
      clear.title = 'Fit the text to its box, which is what a sticky does by default';
      if (!can.enabled) {
        refuse(clear, can.why);
      } else {
        clear.addEventListener('click', () => ctx.style({ font_size: null }));
      }
      control.append(clear);
    }
  }

  if (model.align) {
    const control = row(body, 'Alignment');
    const can = gate(ctx, 'align', 'style');
    segmented(ctx, control, {
      aria: 'Text alignment',
      // `Align::tag` on both sides -- "left", "center", "right" -- so the wire and the
      // document cannot come to spell it differently.
      value: model.align.state === 'uniform' ? model.align.value : null,
      options: ALIGN_OPTIONS,
      enabled: can.enabled,
      why: can.why,
      commit: (next) => ctx.style({ align: next }),
    });
    if (isMixed(model.align)) mixedTag(control);
  }

  // ⚠ **No font family row, and that is the summary's shape rather than an omission here.**
  // `style.rs`'s `Summary` carries no family and its `StyleEdit` has no variant for one, so a
  // picker would be a control with nothing behind it and no value to show in the meantime.
  // The desktop's panel is still the only place a family can be chosen.
}

/**
 * Whether a URL off a board may be handed to `window.open`.
 *
 * ⚠ **This is the XSS door that `textContent` does not cover.** A card's address comes out of
 * a document somebody else may have handled, and `window.open('javascript:...')` runs it in
 * this origin — which is the origin serving every board the user owns. `open_in_browser` on
 * the desktop filters the scheme for the same reason and its comment names the mechanism:
 * a document must not become a way to run things.
 *
 * **Copy is deliberately not filtered**, and the desktop's `copy_link` records why: that path
 * only ever writes characters, and a `mailto:` card's address is exactly what somebody
 * pressing Copy on it wants.
 */
export function isOpenable(url) {
  return typeof url === 'string' && /^https?:/i.test(url.trim());
}

/**
 * A link card's own controls — `properties.rs`'s `link`, row for row: **Show** (how much of
 * the card to draw), the *No preview image fetched yet* line, and **Page** with Open.
 *
 * Fed by `velm_widget_describe`'s `{"kind":"link",…}`, which is the one place the browser
 * says what a card holds: `style.rs`'s `Summary` carries no address, so the earlier version
 * of this section, written against a `link_url` key that never came, drew nothing at all.
 *
 * Copy and the address line are this panel's own, kept from that version: a browser has a
 * clipboard to hand a link to and the desktop's hover text has no touch equivalent.
 */
function linkSection(ctx, body, link) {
  if (!link || link.kind !== 'link') return;

  section(body, 'Link');

  let can = { enabled: true, why: null };
  if (!ctx.canLinkMode) can = { enabled: false, why: missing('velm_link_mode') };
  else if (!link.editable) can = { enabled: false, why: READ_ONLY };
  else if (link.locked) can = { enabled: false, why: 'Everything selected is locked.' };

  const show = row(body, 'Show');
  segmentedText(ctx, show, {
    aria: 'How much of the card to show',
    key: 'link-mode',
    // `CardMode::tag` on both sides. The desktop names the one-line mode *Row*.
    value: link.mode === 'mixed' ? null : link.mode,
    options: [
      { value: 'link', label: 'Row', hint: 'One line: the site and the title' },
      { value: 'card', label: 'Card', hint: 'The title and the description' },
      { value: 'large', label: 'Large', hint: 'The card with its preview picture' },
    ],
    enabled: can.enabled,
    why: can.why,
    commit: (mode) => ctx.linkMode(mode),
  });
  if (link.mode === 'mixed') mixedTag(show);

  // Said rather than left to be discovered, for the desktop's reason: *Large* is the only
  // mode that draws the picture, so choosing it before one has been fetched looks like a mode
  // that does nothing. `has_image` is `false`, not absent, only for one card with none.
  if (link.mode === 'large' && link.has_image === false) {
    row(body, '').append(el('span', 'velm-inspect-hint', 'No preview image fetched yet'));
  }

  // Single selection only: *Open* acts on one page, and three tabs is not what anybody means
  // by pressing it once. The reasons are `properties.rs`'s own.
  const url = typeof link.url === 'string' ? link.url.trim() : '';
  let reach = null;
  if (link.count > 1) reach = 'Select one card to open its page';
  else if (!url) reach = 'This card has no address recorded';

  const page = row(body, 'Page');
  const open = keyed(textButton('Open', url || 'Open the page in a new tab'), 'link-open');
  if (reach) {
    refuse(open, reach);
  } else if (!isOpenable(url)) {
    refuse(open, 'Only http and https pages can be opened from here');
  } else {
    open.addEventListener('click', () => {
      // `noopener` as well as `noreferrer`: without it the opened page gets a live
      // `window.opener` handle back into the board.
      window.open(url, '_blank', 'noopener,noreferrer');
    });
  }
  page.append(open);

  const copy = keyed(iconButton('Copy link', 'Copy the address', ICONS.duplicate), 'link-copy');
  const clipboard = typeof navigator !== 'undefined' && navigator.clipboard;
  if (reach) {
    refuse(copy, reach);
  } else if (!clipboard) {
    // WebGPU already requires a secure context, so this should be unreachable in a working
    // client — which is exactly why it says so rather than throwing on the press.
    refuse(copy, 'This browser will not give the page a clipboard');
  } else {
    // **Not filtered by scheme**, unlike Open: the desktop's `copy_link` records why — this
    // path only ever writes characters, and a `mailto:` card's address is exactly what
    // somebody pressing Copy on it wants.
    copy.addEventListener('click', () => {
      // A promise nobody awaits still rejects, and an unhandled rejection is a console line
      // on a page whose reader may be holding a tablet with no console.
      Promise.resolve(navigator.clipboard.writeText(url)).then(
        () => ctx.note(''),
        (error) => ctx.note('The address could not be copied: ' + String(error)),
      );
    });
  }
  page.append(copy);

  // ⚠ `textContent`, and the reason is this line specifically: the string is a page address
  // out of a board file. As markup it is an injection; as text it is an address.
  if (url && !reach) {
    const line = el('span', 'velm-inspect-url', url);
    line.title = url;
    body.append(line);
  }
}

// ---------------------------------------------------------------------------------------
// Structured widgets: a table, a kanban board, a mind map, a chart
//
// `velm_widget_describe` says what the lone selection holds — `caret/model.rs`'s `describe`
// is the shape — and `velm_widget_edit` takes one `WidgetEdit` back, `{"op":…}`, as one undo
// step. Every edit carries `scene`, the item this panel was built for, and the Rust refuses
// it when the selection has moved since: the stamp rule from the top of this file, made exact
// because a widget's description does carry its id.
//
// ⚠ **The desktop's panel has none of these sections**, and saying so is the point of this
// note. Native edits a widget's words with the caret and grows it with Tab, ⌘⌫ and ⌥⏎ — all
// of which the browser's caret now does too (`caret.rs`). Rows, columns, cell formats, WIP
// limits, card and branch moves and a chart's numbers have no native control at all, so the
// verbs below are each one call into the widget crate's own tested API (`tests/structured.rs`)
// and `docs/embed/vf2.md` lists them as beyond-native. Nothing here re-derives a rule: what
// may be removed, what a move clamps to, what a scatter refuses — the Rust decides and its
// sentence is shown. The panel only greys what it can see is pointless *before* the press.
//
// Per-field controls act on the field the panel is pointed at — the cell, card or node the
// caret was last in, or the one chosen from a picker here (`velm_widget_focus`).
// ---------------------------------------------------------------------------------------

/** The kinds `velm_widget_describe` has anything to say about. */
const DESCRIBED_KINDS = new Set(['table', 'kanban', 'mindmap', 'chart', 'link_preview', 'embed']);

/** The sentence on every control of a board the browser may only look at. */
const READ_ONLY = 'This board cannot be edited here';

/**
 * Whether the summary's selection is one `velm_widget_describe` could describe.
 *
 * ⚠ **The reason this exists is cost, not correctness.** The describe decodes a widget's
 * whole token — a large table is tens of kilobytes of JSON — and the poll runs every 150ms.
 * Asking only while the panel is open and the selection could be a widget or a link card is
 * what keeps that decode off every other selection, and off every tick of a closed panel.
 */
export function mayDescribe(model) {
  if (!model || !model.count) return false;
  const kinds = Array.isArray(model.kinds) ? model.kinds : [];
  return kinds.length > 0 && kinds.every((kind) => DESCRIBED_KINDS.has(kind));
}

/**
 * `velm_widget_describe`'s answer, read.
 *
 * `{ busy: true }` when a frame held the viewer — keep the last reading, `selection_summary`'s
 * rule. Otherwise `{ key, model }`: `key` is the string compared to decide a rebuild and
 * `model` is the parsed object, or `null` for *nothing to describe*. Anything that does not
 * parse is nothing rather than a throw: this runs inside the poll.
 */
export function readWidgetReply(raw) {
  if (raw === null || raw === undefined) return { key: 'null', model: null };
  const text = String(raw);
  if (text === 'busy') return { busy: true };
  if (text === '' || text === 'null') return { key: 'null', model: null };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && typeof parsed.kind === 'string') {
      return { key: text, model: parsed };
    }
  } catch (error) {
    // Not JSON: nothing to describe, and the panel goes on without the section.
  }
  return { key: 'null', model: null };
}

/** A count and its noun: `1 row`, `3 rows`. */
export function counted(n, one, many) {
  return n + ' ' + (n === 1 ? one : many);
}

/**
 * A typed number as a whole count in `[low, high]`.
 *
 * `Math.max`/`Math.min` rather than one clamp helper, and in that order, so a `high` below
 * `low` — a table with no rows to make headers of — answers `low` rather than something
 * outside both.
 */
export function wholeIn(n, low, high) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return low;
  return Math.max(low, Math.min(high, v));
}

/** The first letter up: the Rust's refusals are clauses, the panel's note is a sentence. */
export function capitalised(text) {
  const s = String(text || '');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** Stable identity for a control, so a rebuild can hand focus back to it. */
function keyed(node, key) {
  node.dataset.velmKey = key;
  return node;
}

function textButton(label, hint) {
  const node = el('button', 'velm-inspect-btn', label);
  node.type = 'button';
  node.title = hint;
  return node;
}

/** Wires a button to `run`, or refuses it with the gate's sentence. */
function press(button, can, run) {
  if (!can.enabled) {
    refuse(button, can.why);
  } else {
    button.addEventListener('click', run);
  }
  return button;
}

/** A row of buttons under a section, wrapping when the panel is narrow. */
function actions(parent) {
  const line = el('div', 'velm-inspect-actions');
  parent.append(line);
  return line;
}

/** A labelled row whose control takes the rest of the width: a text field, a picker. */
function wideRow(parent, label) {
  const control = row(parent, label);
  control.classList.add('velm-inspect-grow');
  return control;
}

function hint(parent, text) {
  parent.append(el('div', 'velm-inspect-hint', text));
}

/**
 * Whether a widget's controls may be pressed, and the sentence if not.
 *
 * Three refusals, in the order a reader can do something about them: this build has no verb
 * (nothing to do), the board is read-only here (nothing to do), the item is locked (the
 * padlock in the header above is the way out).
 */
function widgetGate(ctx, w) {
  if (!ctx.canWidget) return { enabled: false, why: missing('velm_widget_edit') };
  if (!w.editable) return { enabled: false, why: READ_ONLY };
  if (w.locked) return { enabled: false, why: 'It is locked. Unlock it in the header to change it' };
  return { enabled: true, why: null };
}

/** `can` unless `ok` is false, in which case the button says `why` instead. */
function unless(can, ok, why) {
  if (!can.enabled) return can;
  return ok ? can : { enabled: false, why };
}

/**
 * One line of words, committed on Enter and on blur.
 *
 * `numberField`'s rules, for text: no `input` listener, because a cell rewritten per keystroke
 * is a CRDT write and an undo step per letter; Escape puts back what was shown. Every widget
 * field is one line by definition (`EditPart::is_single_line`), which is why this is an
 * `<input>` and not a `<textarea>`.
 *
 * ⚠ **Compared against what the field showed, not against the model's string.** An `<input>`
 * strips line breaks from the value it is given, so a cell imported with a break in it would
 * otherwise read as *changed* on the first blur and be rewritten without its break by nobody's
 * decision. Comparing against the sanitised value commits only what somebody typed.
 */
function textField(ctx, parent, spec) {
  const input = el('input', 'velm-inspect-text');
  input.type = 'text';
  input.setAttribute('aria-label', spec.aria);
  input.autocomplete = 'off';
  if (spec.key) keyed(input, spec.key);
  if (spec.placeholder) input.placeholder = spec.placeholder;
  input.value = typeof spec.value === 'string' ? spec.value : '';
  let shown = input.value;

  if (!spec.enabled) {
    refuse(input, spec.why);
  } else {
    let focusStamp = null;
    input.addEventListener('focus', () => {
      focusStamp = ctx.stampNow();
    });
    const revert = () => {
      input.value = shown;
    };
    const commit = () => {
      const typed = input.value;
      if (typed === shown) return;
      if (focusStamp !== null && focusStamp !== ctx.stampNow()) {
        ctx.note('The selection changed before those words were committed, so they were not applied.');
        return revert();
      }
      shown = typed;
      spec.commit(typed);
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (event) => {
      // ⚠ Not while an input method is composing: Enter there picks a candidate, and a
      // commit on it would write half a Japanese word.
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        commit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        revert();
        input.blur();
      }
    });
  }

  parent.append(input);
  return input;
}

/**
 * A bare number box for a grid: a chart value, a WIP limit, a point's coordinate.
 *
 * `numberField` without its label cell, and with one rule it does not have: when
 * `spec.allowEmpty`, an emptied box commits `null` — *a gap* for a chart value, *no limit*
 * for a column — because there both are real states the document keeps apart from zero.
 * Text the browser cannot read as a number (`validity.badInput`) is put back, not taken as
 * empty, so a typo cannot turn a value into a gap.
 */
function bareNumber(ctx, parent, spec) {
  const input = el('input', 'velm-inspect-num');
  input.type = 'number';
  input.inputMode = 'decimal';
  input.step = 'any';
  input.setAttribute('aria-label', spec.aria);
  if (spec.key) keyed(input, spec.key);
  if (spec.placeholder) input.placeholder = spec.placeholder;
  const present = typeof spec.value === 'number' && Number.isFinite(spec.value);
  // Every digit the document holds — a chart's 12.75 is not to be shown as 12.8, because
  // committing what is shown would then round the data.
  let shown = present ? String(spec.value) : '';
  input.value = shown;

  if (!spec.enabled) {
    refuse(input, spec.why);
  } else {
    let focusStamp = null;
    input.addEventListener('focus', () => {
      focusStamp = ctx.stampNow();
    });
    const revert = () => {
      input.value = shown;
    };
    const commit = () => {
      if (input.validity && input.validity.badInput) return revert();
      const typed = input.value.trim();
      let next = null;
      if (typed === '') {
        if (!spec.allowEmpty || shown === '') return revert();
      } else {
        next = Number(typed);
        if (!Number.isFinite(next)) return revert();
        if (shown !== '' && next === Number(shown)) return;
      }
      if (focusStamp !== null && focusStamp !== ctx.stampNow()) {
        ctx.note('The selection changed before that number was committed, so it was not applied.');
        return revert();
      }
      shown = next === null ? '' : String(next);
      spec.commit(next);
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        revert();
        input.blur();
      }
    });
  }

  parent.append(input);
  return input;
}

/**
 * A drop-down over a fixed set of choices. Emits on `change`, which a `<select>` fires once,
 * when the choice is made.
 *
 * `options` holds `{value, label, disabled?, title?}`, or `{group, options}` for an
 * `<optgroup>`. `placeholder` adds a first, unselectable line for *nothing chosen yet*.
 */
function selectControl(ctx, parent, spec) {
  const select = el('select', 'velm-inspect-select');
  select.setAttribute('aria-label', spec.aria);
  if (spec.key) keyed(select, spec.key);
  const add = (into, option) => {
    // `textContent` and the `label` property: the words are a card's or a node's, out of a
    // board, so they are text and never markup.
    const node = el('option', null, option.label);
    node.value = String(option.value);
    if (option.disabled) node.disabled = true;
    if (option.title) node.title = option.title;
    into.append(node);
  };
  if (spec.placeholder !== undefined) {
    const none = el('option', null, spec.placeholder);
    none.value = '';
    none.disabled = true;
    select.append(none);
  }
  for (const entry of spec.options) {
    if (entry.group !== undefined) {
      const group = document.createElement('optgroup');
      group.label = entry.group;
      for (const option of entry.options) add(group, option);
      select.append(group);
    } else {
      add(select, entry);
    }
  }
  select.value = spec.value === null || spec.value === undefined ? '' : String(spec.value);

  if (!spec.enabled) {
    refuse(select, spec.why);
  } else {
    select.addEventListener('change', () => {
      if (select.value !== '') spec.commit(select.value);
    });
  }
  parent.append(select);
  return select;
}

/** `segmented`, with words instead of icons: Row/Card/Large, Curve/Elbow/Straight, On/Off. */
function segmentedText(ctx, parent, spec) {
  const group = el('div', 'velm-inspect-seg velm-inspect-seg-text');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', spec.aria);
  for (const option of spec.options) {
    const button = textButton(option.label, option.hint || option.label);
    if (spec.key) keyed(button, spec.key + ':' + option.value);
    button.setAttribute('aria-pressed', String(option.value === spec.value));
    if (!spec.enabled) {
      refuse(button, spec.why);
    } else {
      button.addEventListener('click', () => spec.commit(option.value));
    }
    group.append(button);
  }
  parent.append(group);
  return group;
}

/** A pressed-or-not button: bold, italic, a branch folded. */
function toggleButton(label, hint, pressed) {
  const button = textButton(label, hint);
  button.setAttribute('aria-pressed', String(Boolean(pressed)));
  return button;
}

// --- Table -----------------------------------------------------------------------------

/**
 * A table: its size and header bands, then the cell the panel is pointed at — its words,
 * its own format, its column's width and its row's height, and the row and column it is in.
 *
 * The cell's format shows what the cell **resolves** to, so a header row's bold reads as on,
 * while a press writes the cell's **own** setting — `vellum_table::CellStyle`'s layering. The
 * *Default* buttons clear the cell's own setting so it shows its row, column and table again.
 */
function tableSection(ctx, body, w) {
  const can = widgetGate(ctx, w);
  const send = (edit) => ctx.widget(w.scene, edit);

  section(body, 'Table');
  const size = row(body, 'Size');
  size.append(el('span', 'velm-inspect-readout',
    counted(w.rows, 'row', 'rows') + ' × ' + counted(w.cols, 'column', 'columns')));

  const headRows = row(body, 'Header rows');
  numberField(ctx, headRows, {
    label: '',
    aria: 'Header rows',
    value: w.header_rows,
    enabled: can.enabled,
    why: can.why,
    commit: (n) => send({ op: 'header_rows', count: wholeIn(n, 0, w.rows) }),
  });
  const headCols = row(body, 'Header columns');
  numberField(ctx, headCols, {
    label: '',
    aria: 'Header columns',
    value: w.header_cols,
    enabled: can.enabled,
    why: can.why,
    commit: (n) => send({ op: 'header_columns', count: wholeIn(n, 0, w.cols) }),
  });

  const cell = w.cell;
  if (!cell) {
    const line = actions(body);
    line.append(
      press(keyed(textButton('Add row', 'Add a row at the bottom'), 'table:add-row'), can,
        () => send({ op: 'insert_row', at: w.rows })),
      press(keyed(textButton('Add column', 'Add a column on the right'), 'table:add-col'), can,
        () => send({ op: 'insert_column', at: w.cols })),
    );
    hint(body, 'Double-click a cell to type in it. Its format, row and column are then here.');
    return;
  }

  const at = { row: cell.row, col: cell.col };
  const own = cell.own || {};
  const resolved = cell.resolved || {};
  const style = (key, value) => send({ op: 'cell_style', ...at, key, value });

  section(body, 'Cell · row ' + (cell.row + 1) + ', column ' + (cell.col + 1));

  textField(ctx, wideRow(body, 'Text'), {
    aria: 'Cell text',
    key: 'table:text',
    value: cell.text,
    enabled: can.enabled,
    why: can.why,
    commit: (text) => send({ op: 'cell_text', ...at, text }),
  });

  const look = row(body, 'Style');
  const bold = keyed(toggleButton('B', 'Bold', resolved.bold), 'table:bold');
  bold.classList.add('velm-inspect-bold');
  bold.setAttribute('aria-label', 'Bold');
  const italic = keyed(toggleButton('I', 'Italic', resolved.italic), 'table:italic');
  italic.classList.add('velm-inspect-italic');
  italic.setAttribute('aria-label', 'Italic');
  look.append(
    press(bold, can, () => style('bold', !resolved.bold)),
    press(italic, can, () => style('italic', !resolved.italic)),
  );
  segmented(ctx, look, {
    aria: 'Cell alignment',
    value: resolved.align,
    options: ALIGN_OPTIONS,
    enabled: can.enabled,
    why: can.why,
    commit: (next) => style('align', next),
  });

  cellColour(ctx, body, {
    label: 'Fill',
    key: 'fill',
    own: own.fill,
    resolved: resolved.fill,
    fallback: { hex: '#ffffff', alpha: 255 },
    can,
    style,
  });
  cellColour(ctx, body, {
    label: 'Text colour',
    key: 'text_color',
    own: own.text_color,
    resolved: resolved.text_color,
    fallback: { hex: '#22282c', alpha: 255 },
    can,
    style,
  });

  const font = row(body, 'Font size');
  const fontField = numberField(ctx, font, {
    label: '',
    aria: 'Cell font size in world units',
    value: typeof own.font_size === 'number' ? own.font_size : '',
    enabled: can.enabled,
    why: can.why,
    commit: (n) => style('font_size', n),
  });
  // The size it inherits, as the placeholder: grey, so it reads as *what this cell gets* and
  // not as a number the cell sets.
  if (typeof own.font_size !== 'number' && typeof resolved.font_size === 'number') {
    fontField.placeholder = num1(resolved.font_size);
  } else if (typeof own.font_size === 'number') {
    font.append(press(keyed(textButton('Default', 'Use the row, column and table size'),
      'table:font-default'), can, () => style('font_size', null)));
  }

  trackRow(ctx, body, {
    label: 'Column width',
    key: 'table:width',
    aria: 'Column width in world units',
    fixed: cell.column && typeof cell.column.fixed === 'number' ? cell.column.fixed : null,
    autoHint: 'Fit the column to its words',
    can,
    commit: (width) => send({ op: 'column_width', col: cell.col, width }),
  });
  trackRow(ctx, body, {
    label: 'Row height',
    key: 'table:height',
    aria: 'Row height in world units',
    fixed: cell.row_size && typeof cell.row_size.fixed === 'number' ? cell.row_size.fixed : null,
    autoHint: 'Fit the row to its words',
    can,
    commit: (height) => send({ op: 'row_height', row: cell.row, height }),
  });

  const rowsLine = row(body, 'Row');
  rowsLine.append(
    press(keyed(textButton('Above', 'Insert a row above this one'), 'table:row-above'), can,
      () => send({ op: 'insert_row', at: cell.row })),
    press(keyed(textButton('Below', 'Insert a row below this one'), 'table:row-below'), can,
      () => send({ op: 'insert_row', at: cell.row + 1 })),
    press(keyed(iconButton('Delete row', 'Delete this row', ICONS.trash), 'table:row-delete'),
      unless(can, w.rows > 1, 'A table keeps at least one row'),
      () => send({ op: 'remove_row', at: cell.row })),
  );
  const colsLine = row(body, 'Column');
  colsLine.append(
    press(keyed(textButton('Left', 'Insert a column to the left'), 'table:col-left'), can,
      () => send({ op: 'insert_column', at: cell.col })),
    press(keyed(textButton('Right', 'Insert a column to the right'), 'table:col-right'), can,
      () => send({ op: 'insert_column', at: cell.col + 1 })),
    press(keyed(iconButton('Delete column', 'Delete this column', ICONS.trash), 'table:col-delete'),
      unless(can, w.cols > 1, 'A table keeps at least one column'),
      () => send({ op: 'remove_column', at: cell.col })),
  );

  const tidy = actions(body);
  tidy.append(
    press(keyed(textButton('Clear text', 'Empty this cell and keep its format'), 'table:clear'),
      unless(can, Boolean(cell.text), 'This cell is already empty'),
      () => send({ op: 'clear_cell', ...at })),
    press(keyed(textButton('Reset format', 'Show what the row, column and table say again'),
      'table:reset'), unless(can, hasOwnStyle(own), 'This cell sets nothing of its own'),
    () => send({ op: 'reset_cell_style', ...at })),
  );
}

/** Whether a cell sets any property itself, rather than inheriting all of them. */
function hasOwnStyle(own) {
  return Object.keys(own).some((key) => own[key] !== null && own[key] !== undefined);
}

/** A cell's colour row: the swatch shows what it resolves to; Default clears its own. */
function cellColour(ctx, body, spec) {
  const control = row(body, spec.label);
  const shown = spec.own || spec.resolved || spec.fallback;
  colorControl(ctx, control, {
    label: spec.label,
    value: shown,
    alpha: shown.alpha,
    enabled: spec.can.enabled,
    why: spec.can.why,
    commit: (next) => spec.style(spec.key, next),
  });
  if (spec.own) {
    control.append(press(keyed(textButton('Default', 'Use the row, column and table colour'),
      'table:' + spec.key + '-default'), spec.can, () => spec.style(spec.key, null)));
  } else {
    control.append(el('span', 'velm-inspect-mixed', 'Default'));
  }
}

/** A column width or a row height: a number when it is fixed, *Auto* when it fits. */
function trackRow(ctx, body, spec) {
  const control = row(body, spec.label);
  const field = numberField(ctx, control, {
    label: '',
    aria: spec.aria,
    value: spec.fixed === null ? '' : spec.fixed,
    enabled: spec.can.enabled,
    why: spec.can.why,
    // Sent as typed: `caret/model.rs` refuses a width that is not above zero with a sentence,
    // and one rule in one place beats a second copy of it here.
    commit: (n) => spec.commit(n),
  });
  field.min = '8';
  if (spec.fixed === null) {
    field.placeholder = 'Auto';
  } else {
    control.append(press(keyed(textButton('Auto', spec.autoHint), spec.key + '-auto'), spec.can,
      () => spec.commit(null)));
  }
}

// --- Kanban ----------------------------------------------------------------------------

/** Where a card is: its column, the column's index, and the card's index in it. */
export function cardPlace(columns, cardId) {
  const list = Array.isArray(columns) ? columns : [];
  for (let c = 0; c < list.length; c += 1) {
    const cards = Array.isArray(list[c].cards) ? list[c].cards : [];
    const index = cards.findIndex((card) => card.id === cardId);
    if (index >= 0) return { column: list[c], columnIndex: c, index, card: cards[index] };
  }
  return null;
}

/** A column's name in a picker: its title, or what it is when it has none. */
function columnName(column, index) {
  const title = typeof column.title === 'string' ? column.title.trim() : '';
  return title || 'Column ' + (index + 1);
}

/** A card's name in a picker. */
function cardName(card) {
  const label = typeof card.label === 'string' ? card.label.trim() : '';
  return label || '(empty card)';
}

/**
 * A kanban board: its title; every column with its name, place, WIP limit and an *Add card*;
 * then the card the panel is pointed at — its words, which column it is in and where.
 */
function kanbanSection(ctx, body, w) {
  const can = widgetGate(ctx, w);
  const send = (edit) => ctx.widget(w.scene, edit);
  const columns = Array.isArray(w.columns) ? w.columns : [];

  section(body, 'Kanban board');
  textField(ctx, wideRow(body, 'Title'), {
    aria: 'Board title',
    key: 'kanban:title',
    value: w.title,
    enabled: can.enabled,
    why: can.why,
    commit: (text) => send({ op: 'board_title', text }),
  });

  section(body, 'Columns');
  columns.forEach((column, index) => {
    const block = el('div', 'velm-inspect-block');
    const head = el('div', 'velm-inspect-item');
    textField(ctx, head, {
      aria: 'Name of column ' + (index + 1),
      key: 'kanban:column-title:' + column.id,
      value: column.title,
      placeholder: 'Column ' + (index + 1),
      enabled: can.enabled,
      why: can.why,
      commit: (title) => send({ op: 'rename_column', column: column.id, title }),
    });
    head.append(
      press(keyed(iconButton('Move column left', 'Move this column left', ICON_LEFT),
        'kanban:column-left:' + column.id), unless(can, index > 0, 'Already the first column'),
      () => send({ op: 'move_kanban_column', column: column.id, to: index - 1 })),
      press(keyed(iconButton('Move column right', 'Move this column right', ICON_RIGHT),
        'kanban:column-right:' + column.id),
      unless(can, index + 1 < columns.length, 'Already the last column'),
      () => send({ op: 'move_kanban_column', column: column.id, to: index + 1 })),
      press(keyed(iconButton('Delete column', 'Delete this column and its cards', ICONS.trash),
        'kanban:column-delete:' + column.id),
      unless(can, columns.length > 1, 'A kanban board keeps its last column'),
      () => send({ op: 'remove_kanban_column', column: column.id })),
    );

    const meta = el('div', 'velm-inspect-item');
    const limited = typeof column.limit === 'number';
    // Over its limit is the one state of a column that matters at a glance, and the board
    // already marks it; the count here says so in words.
    const over = limited && column.count > column.limit;
    const tally = el('span', 'velm-inspect-readout', counted(column.count, 'card', 'cards'));
    if (over) {
      tally.classList.add('velm-inspect-over');
      tally.title = 'Over its limit of ' + column.limit;
    }
    const limitId = 'velm-i-' + (nextId += 1);
    const limitLabel = el('label', 'velm-inspect-label', 'Limit');
    limitLabel.htmlFor = limitId;
    meta.append(tally, limitLabel);
    const limit = bareNumber(ctx, meta, {
      aria: 'Card limit of column ' + (index + 1) + ', empty for none',
      key: 'kanban:limit:' + column.id,
      value: limited ? column.limit : null,
      placeholder: 'None',
      // ⚠ Empty is *no limit* and `0` is a limit — `vellum-flow` keeps a zero limit as a
      // holding column that should stay empty, and the two must not be folded together.
      allowEmpty: true,
      enabled: can.enabled,
      why: can.why,
      commit: (n) => {
        if (n !== null && n < 0) {
          // Not clamped to 0, which would quietly turn a typo into a holding column.
          ctx.note('A limit is a number of cards, or empty for none.');
          ctx.redraw();
          return;
        }
        send({ op: 'wip_limit', column: column.id, limit: n === null ? null : wholeIn(n, 0, 9999) });
      },
    });
    limit.id = limitId;
    limit.min = '0';
    limit.step = '1';
    meta.append(press(keyed(textButton('Add card', 'Add a card at the bottom of this column'),
      'kanban:add-card:' + column.id), can,
    () => send({ op: 'add_card', column: column.id, label: '', at: null })));

    block.append(head, meta);
    body.append(block);
  });
  actions(body).append(press(keyed(textButton('Add column', 'Add a column on the right'),
    'kanban:add-column'), can, () => send({ op: 'add_column', title: '', at: null })));

  // The card the panel is pointed at: the caret's, or the one picked here.
  const cardId = w.focus && typeof w.focus.card === 'number' ? w.focus.card : null;
  const place = cardId === null ? null : cardPlace(columns, cardId);
  const total = columns.reduce((sum, column) => sum + (column.count || 0), 0);

  section(body, 'Card');
  if (!total) {
    hint(body, 'No cards yet. Add one to a column above.');
    return;
  }
  selectControl(ctx, wideRow(body, 'Card'), {
    aria: 'The card these controls change',
    key: 'kanban:pick',
    placeholder: 'Choose a card…',
    value: place ? place.card.id : null,
    options: columns.map((column, index) => ({
      group: columnName(column, index),
      options: (column.cards || []).map((card) => ({ value: card.id, label: cardName(card) })),
    })),
    enabled: ctx.canFocus,
    why: missing('velm_widget_focus'),
    commit: (value) => ctx.focusPart(w.scene, { card: Number(value) }),
  });
  if (!place) {
    hint(body, 'Double-click a card, or choose one above.');
    return;
  }

  const id = place.card.id;
  textField(ctx, wideRow(body, 'Words'), {
    aria: 'Card words',
    key: 'kanban:card-label',
    value: place.card.label,
    enabled: can.enabled,
    why: can.why,
    commit: (label) => send({ op: 'rename_card', card: id, label }),
  });
  selectControl(ctx, wideRow(body, 'Column'), {
    aria: 'The column this card is in',
    key: 'kanban:card-column',
    value: place.column.id,
    options: columns.map((column, index) => ({ value: column.id, label: columnName(column, index) })),
    enabled: can.enabled,
    why: can.why,
    // To the bottom of the column it is moved to — where a dropped card lands when nothing
    // says otherwise, and where it is easiest to find again.
    commit: (value) => {
      const to = columns.find((column) => String(column.id) === value);
      if (to && to.id !== place.column.id) {
        send({ op: 'move_card', card: id, column: to.id, index: to.count || 0 });
      }
    },
  });
  const order = row(body, 'Order');
  const count = place.column.count || 0;
  order.append(
    press(keyed(iconButton('Move card up', 'Move this card up', ICON_UP), 'kanban:card-up'),
      unless(can, place.index > 0, 'Already the first card in its column'),
      () => send({ op: 'move_card', card: id, column: place.column.id, index: place.index - 1 })),
    press(keyed(iconButton('Move card down', 'Move this card down', ICON_DOWN), 'kanban:card-down'),
      unless(can, place.index + 1 < count, 'Already the last card in its column'),
      () => send({ op: 'move_card', card: id, column: place.column.id, index: place.index + 1 })),
  );
  actions(body).append(
    press(keyed(textButton('Add card below', 'Add a card under this one'), 'kanban:card-add'), can,
      () => send({ op: 'add_card', column: place.column.id, label: '', at: place.index + 1 })),
    press(keyed(textButton('Delete card', 'Delete this card'), 'kanban:card-delete'), can,
      () => send({ op: 'remove_card', card: id })),
  );
}

// --- Mind map --------------------------------------------------------------------------

/** `caret/model.rs`'s `layout_tag`, with the words for each. Seven: every shape it draws. */
const MINDMAP_LAYOUTS = [
  { value: 'tree-right', label: 'Tree, to the right' },
  { value: 'tree-left', label: 'Tree, to the left' },
  { value: 'tree-down', label: 'Tree, downwards' },
  { value: 'tree-up', label: 'Tree, upwards' },
  { value: 'balanced-horizontal', label: 'Both sides' },
  { value: 'balanced-vertical', label: 'Above and below' },
  { value: 'radial', label: 'Radial' },
];

const MINDMAP_LINES = [
  { value: 'curve', label: 'Curve', hint: 'Curved branches' },
  { value: 'elbow', label: 'Elbow', hint: 'Right-angled branches' },
  { value: 'straight', label: 'Straight', hint: 'Straight branches' },
];

/**
 * A node's line in the picker: indented by its depth with no-break spaces — a `<select>`
 * drops ordinary leading spaces — and named by its words, or by what it is when it has none.
 */
export function nodeOptionLabel(node) {
  const depth = Math.max(0, Math.min(12, Number(node.depth) || 0));
  const words = typeof node.text === 'string' ? node.text.trim() : '';
  const name = words || (depth === 0 ? '(central idea)' : '(empty idea)');
  const folded = node.collapsed && node.children > 0 ? ' ▸' : '';
  return '   '.repeat(depth) + name + folded;
}

/**
 * A mind map: its layout and its lines, then the node the panel is pointed at — the caret's,
 * one picked here, or the central idea — with its words, a child or a sibling to add, its
 * place among its siblings, its branch, and Delete.
 */
function mindmapSection(ctx, body, w) {
  const can = widgetGate(ctx, w);
  const send = (edit) => ctx.widget(w.scene, edit);
  const node = w.node || null;

  section(body, 'Mind map');
  selectControl(ctx, wideRow(body, 'Layout'), {
    aria: 'Mind map layout',
    key: 'mindmap:layout',
    value: w.layout,
    options: MINDMAP_LAYOUTS,
    enabled: can.enabled,
    why: can.why,
    commit: (kind) => send({ op: 'layout', kind }),
  });
  segmentedText(ctx, row(body, 'Lines'), {
    aria: 'Branch lines',
    key: 'mindmap:lines',
    value: w.connectors,
    options: MINDMAP_LINES,
    enabled: can.enabled,
    why: can.why,
    commit: (shape) => send({ op: 'connectors', shape }),
  });

  if (!node) return;

  section(body, 'Idea');
  const nodes = Array.isArray(w.nodes) ? w.nodes : [];
  selectControl(ctx, wideRow(body, 'Idea'), {
    aria: 'The idea these controls change',
    key: 'mindmap:pick',
    value: node.id,
    options: nodes.map((each) => ({ value: each.id, label: nodeOptionLabel(each) })),
    enabled: ctx.canFocus,
    why: missing('velm_widget_focus'),
    commit: (value) => ctx.focusPart(w.scene, { node: value }),
  });
  textField(ctx, wideRow(body, 'Words'), {
    aria: 'Idea words',
    key: 'mindmap:text',
    value: node.text,
    enabled: can.enabled,
    why: can.why,
    commit: (text) => send({ op: 'rename_node', node: node.id, text }),
  });

  actions(body).append(
    press(keyed(textButton('Add child', 'Add an idea under this one (Tab while typing)'),
      'mindmap:child'), can, () => send({ op: 'add_child', node: node.id, text: '' })),
    press(keyed(textButton('Add sibling', 'Add an idea beside this one'), 'mindmap:sibling'),
      unless(can, !node.root, 'The central idea has no siblings'),
      () => send({ op: 'add_sibling', node: node.id, text: '' })),
  );

  const move = row(body, 'Move');
  move.append(
    press(keyed(iconButton('Move up', 'Before the idea above it', ICON_UP), 'mindmap:up'),
      unless(can, node.can_up, node.root ? 'The central idea does not move' : 'Already first'),
      () => send({ op: 'shift_node', node: node.id, by: -1 })),
    press(keyed(iconButton('Move down', 'After the idea below it', ICON_DOWN), 'mindmap:down'),
      unless(can, node.can_down, node.root ? 'The central idea does not move' : 'Already last'),
      () => send({ op: 'shift_node', node: node.id, by: 1 })),
    // Out, then in: a left chevron before a right one, as every indent pair is read.
    press(keyed(iconButton('Outdent', 'Out one level, after its parent', ICON_LEFT),
      'mindmap:outdent'), unless(can, node.can_outdent, 'Already as far out as it goes'),
    () => send({ op: 'outdent', node: node.id })),
    press(keyed(iconButton('Indent', 'Under the idea above it', ICON_RIGHT), 'mindmap:indent'),
      unless(can, node.can_indent, 'There is no idea above it to go under'),
      () => send({ op: 'indent', node: node.id })),
  );

  // A verb that names what it will do, rather than a pressed state: *Fold* and *Unfold* read
  // at a glance, where a lit *Folded* has to be decoded.
  const branch = row(body, 'Branch');
  branch.append(press(keyed(textButton(node.collapsed ? 'Unfold' : 'Fold',
    (node.collapsed ? 'Show' : 'Hide') + ' the ideas under it (⌥⏎ while typing)'),
  'mindmap:fold'), unless(can, node.children > 0, 'This idea has no branch to fold'),
  () => send({ op: 'toggle_fold', node: node.id })));
  if (node.children > 0) {
    branch.append(el('span', 'velm-inspect-readout', counted(node.children, 'idea', 'ideas')));
  }

  actions(body).append(press(keyed(textButton('Delete idea', 'Delete this idea and everything under it'),
    'mindmap:delete'), unless(can, !node.root, 'A mind map’s central idea cannot be removed'),
  () => send({ op: 'remove_node', node: node.id })));
}

// --- Chart -----------------------------------------------------------------------------

/**
 * `caret/model.rs`'s `chart_tag`, with words. `points` marks the one form that plots x/y
 * pairs: a chart's data is one shape or the other, and the Rust refuses a change of type
 * that would have to invent numbers or drop names — so the picker greys those before the
 * press, with the same reason.
 */
const CHART_TYPES = [
  { value: 'bar', label: 'Bars' },
  { value: 'stacked-bar', label: 'Stacked bars' },
  { value: 'horizontal-bar', label: 'Horizontal bars' },
  { value: 'stacked-horizontal-bar', label: 'Stacked horizontal bars' },
  { value: 'line', label: 'Line with points' },
  { value: 'line-plain', label: 'Line' },
  { value: 'area', label: 'Area' },
  { value: 'stacked-area', label: 'Stacked area' },
  { value: 'pie', label: 'Pie' },
  { value: 'donut', label: 'Donut' },
  { value: 'scatter', label: 'Scatter', points: true },
];

/** The chart types, each disabled with the reason when this chart's data cannot show it. */
export function chartTypeOptions(shape) {
  const points = shape === 'points';
  return CHART_TYPES.map((type) => {
    const fits = Boolean(type.points) === points;
    return {
      value: type.value,
      label: type.label,
      disabled: !fits,
      title: fits ? undefined
        : points ? 'This chart’s data is x/y points, which only a scatter can show'
          : 'A scatter needs x/y points, and this chart’s data is named categories',
    };
  });
}

/** A chart: its type and gridlines, then its numbers — categories by series, or x/y points. */
function chartSection(ctx, body, w) {
  const can = widgetGate(ctx, w);
  const send = (edit) => ctx.widget(w.scene, edit);
  const data = w.data || {};

  section(body, 'Chart');
  selectControl(ctx, wideRow(body, 'Type'), {
    aria: 'Chart type',
    key: 'chart:type',
    value: w.type,
    options: chartTypeOptions(data.shape),
    enabled: can.enabled,
    why: can.why,
    commit: (kind) => send({ op: 'chart_kind', kind }),
  });
  segmentedText(ctx, row(body, 'Gridlines'), {
    aria: 'Gridlines',
    key: 'chart:grid',
    value: Boolean(w.gridlines),
    options: [{ value: true, label: 'On' }, { value: false, label: 'Off' }],
    enabled: can.enabled,
    why: can.why,
    commit: (on) => send({ op: 'gridlines', on }),
  });

  section(body, 'Data');
  if (data.shape === 'points') {
    pointsData(ctx, body, data, can, send);
  } else {
    categoryData(ctx, body, data, can, send);
  }
}

/**
 * A bar, line, area or pie chart's numbers, as the grid they are: a category per row, a
 * series per column, a name field at the head of each. An empty box is **a gap** — no bar, a
 * break in the line — which the document keeps apart from zero.
 */
function categoryData(ctx, body, data, can, send) {
  const categories = Array.isArray(data.categories) ? data.categories : [];
  const series = Array.isArray(data.series) ? data.series : [];
  const scroll = el('div', 'velm-inspect-data');
  const grid = el('div', 'velm-inspect-data-grid');
  // Per chart, because the column count is the series count. Scrolls sideways past four.
  grid.style.gridTemplateColumns =
    'minmax(72px, 1.3fr) repeat(' + series.length + ', minmax(60px, 1fr)) var(--velm-control)';

  grid.append(el('span', 'velm-inspect-data-corner', 'Category'));
  series.forEach((one, s) => {
    textField(ctx, grid, {
      aria: 'Name of series ' + (s + 1),
      key: 'chart:series:' + s,
      value: one.name,
      placeholder: 'Series ' + (s + 1),
      enabled: can.enabled,
      why: can.why,
      commit: (name) => send({ op: 'series_name', index: s, name }),
    });
  });
  grid.append(el('span'));

  grid.append(el('span'));
  series.forEach((one, s) => {
    const cell = el('div', 'velm-inspect-data-tool');
    cell.append(press(keyed(iconButton('Delete series ' + (s + 1), 'Delete this series', ICONS.trash),
      'chart:series-delete:' + s), unless(can, series.length > 1, 'A chart keeps at least one series'),
    () => send({ op: 'remove_series', index: s })));
    grid.append(cell);
  });
  grid.append(el('span'));

  categories.forEach((name, c) => {
    textField(ctx, grid, {
      aria: 'Name of category ' + (c + 1),
      key: 'chart:category:' + c,
      value: name,
      placeholder: 'Category ' + (c + 1),
      enabled: can.enabled,
      why: can.why,
      commit: (next) => send({ op: 'category_name', index: c, name: next }),
    });
    series.forEach((one, s) => {
      const values = Array.isArray(one.values) ? one.values : [];
      bareNumber(ctx, grid, {
        aria: (one.name || 'Series ' + (s + 1)) + ', ' + (name || 'category ' + (c + 1)),
        key: 'chart:value:' + s + ':' + c,
        value: values[c],
        placeholder: '–',
        allowEmpty: true,
        enabled: can.enabled,
        why: can.why,
        commit: (value) => send({ op: 'value', series: s, category: c, value }),
      });
    });
    grid.append(press(keyed(iconButton('Delete category ' + (c + 1), 'Delete this category',
      ICONS.trash), 'chart:category-delete:' + c),
    unless(can, categories.length > 1, 'A chart keeps at least one category'),
    () => send({ op: 'remove_category', index: c })));
  });

  scroll.append(grid);
  body.append(scroll);
  actions(body).append(
    press(keyed(textButton('Add category', 'Add a row of numbers'), 'chart:add-category'), can,
      () => send({ op: 'add_category', name: 'Category ' + (categories.length + 1) })),
    press(keyed(textButton('Add series', 'Add a column of numbers'), 'chart:add-series'), can,
      () => send({ op: 'add_series', name: 'Series ' + (series.length + 1) })),
  );
}

/** A scatter's numbers: each series named, then its points as x and y. */
function pointsData(ctx, body, data, can, send) {
  const series = Array.isArray(data.series) ? data.series : [];
  series.forEach((one, s) => {
    const head = el('div', 'velm-inspect-item');
    textField(ctx, head, {
      aria: 'Name of series ' + (s + 1),
      key: 'chart:series:' + s,
      value: one.name,
      placeholder: 'Series ' + (s + 1),
      enabled: can.enabled,
      why: can.why,
      commit: (name) => send({ op: 'series_name', index: s, name }),
    });
    head.append(press(keyed(iconButton('Delete series ' + (s + 1), 'Delete this series', ICONS.trash),
      'chart:series-delete:' + s), unless(can, series.length > 1, 'A chart keeps at least one series'),
    () => send({ op: 'remove_series', index: s })));
    body.append(head);

    const points = Array.isArray(one.points) ? one.points : [];
    const grid = el('div', 'velm-inspect-data-grid');
    grid.style.gridTemplateColumns = '1fr 1fr var(--velm-control)';
    points.forEach((point, p) => {
      const x = Array.isArray(point) ? point[0] : null;
      const y = Array.isArray(point) ? point[1] : null;
      // Both halves travel together, as `Transform::Position` does: the edit is one point.
      // The other half is read from what was drawn — a point the reader has not touched.
      bareNumber(ctx, grid, {
        aria: 'x of point ' + (p + 1),
        key: 'chart:x:' + s + ':' + p,
        value: x,
        enabled: can.enabled,
        why: can.why,
        commit: (next) => send({ op: 'point', series: s, index: p, x: next, y }),
      });
      bareNumber(ctx, grid, {
        aria: 'y of point ' + (p + 1),
        key: 'chart:y:' + s + ':' + p,
        value: y,
        enabled: can.enabled,
        why: can.why,
        commit: (next) => send({ op: 'point', series: s, index: p, x, y: next }),
      });
      grid.append(press(keyed(iconButton('Delete point ' + (p + 1), 'Delete this point', ICONS.trash),
        'chart:point-delete:' + s + ':' + p), can,
      () => send({ op: 'remove_point', series: s, index: p })));
    });
    if (points.length) body.append(grid);
    actions(body).append(press(keyed(textButton('Add point', 'Add a point after the last one'),
      'chart:add-point:' + s), can, () => send({ op: 'add_point', series: s })));
  });
  actions(body).append(press(keyed(textButton('Add series', 'Add a series of points'),
    'chart:add-series'), can, () => send({ op: 'add_series', name: 'Series ' + (series.length + 1) })));
}

/** The section for whichever widget the describe is about. A link card's is `linkSection`. */
function widgetSections(ctx, body, w) {
  if (!w || typeof w.kind !== 'string') return;
  switch (w.kind) {
    case 'table':
      tableSection(ctx, body, w);
      break;
    case 'kanban':
      kanbanSection(ctx, body, w);
      break;
    case 'mindmap':
      mindmapSection(ctx, body, w);
      break;
    case 'chart':
      chartSection(ctx, body, w);
      break;
    case 'unreadable':
      // Said rather than hidden: the board draws a placeholder for a widget this build
      // cannot read, and the panel is the one place the reason fits.
      section(body, 'Contents');
      hint(body, 'This build cannot read what is inside it, so it cannot be changed here: '
        + String(w.reason || 'the contents are not in a form it knows'));
      break;
    default:
      break;
  }
}

function geometrySection(ctx, body, model) {
  if (!model.x && !model.y && !model.w && !model.h && !model.rotation && !model.bounds) return;

  section(body, 'Position and size');

  const place = gate(ctx, 'position', 'transform');
  const size = gate(ctx, 'size', 'transform');

  // ⚠ **X and Y travel together, because the wire verb is one message carrying both.**
  // `Transform::Position { x, y }` moves the selection so its minimum corner lands there, and
  // there is no verb for one axis — so committing X means sending the Y that is on screen
  // beside it. When either axis reads Mixed there is no honest number for the other half of
  // the pair, and the two fields are refused with the reason rather than sending a Y nobody
  // typed. **An `anchor: {x, y}` on the summary is what would restore typing a multi-selection
  // into place**; it is named in the report as the one field that would.
  const pairable = model.x && model.y
    && model.x.state === 'uniform' && model.y.state === 'uniform';
  const placeWhy = place.enabled
    ? (pairable ? null
      : 'These items are in different places, so there is no single X and Y to type. Drag '
        + 'them on the board instead.')
    : place.why;
  // `size_editable` is read, never re-derived from `count`. `style.rs` decides it — one
  // unlocked item — and states why: for several items the two fields describe a bounding box,
  // and there is no honest reading of "make this box 400 wide" that does not silently choose
  // between stretching the box and resizing every member of it.
  const sizeable = Boolean(model.size_editable) && model.w && model.h
    && model.w.state === 'uniform' && model.h.state === 'uniform';
  const sizeWhy = size.enabled
    ? (sizeable ? null
      : 'Several objects are selected, so one width and height cannot describe them.')
    : size.why;

  // ⚠ **Read from the *live* model, not from the one this render was built from**, and that
  // distinction is the whole of a bug that only appears when two fields are used in a row.
  //
  // Enter commits without blurring — deliberately, so X then Tab then Y is one gesture — so
  // focus never leaves the panel and the rebuild stays deferred for the whole run. The
  // captured `model` therefore still holds the X the reader has already changed, and pairing
  // Y's commit against it sends the **old** X back: the second edit silently reverts the
  // first. Asking the poll's latest copy instead is what makes a chain of edits accumulate
  // rather than fight.
  //
  // The fall-back to the drawn value is for the case where the live property is not uniform;
  // the commit stamp drops those commits anyway, so this only decides what a doomed message
  // would have said.
  const pair = (key) => {
    const live = ctx.live();
    const now = live && live[key];
    if (now && now.state === 'uniform') return now.value;
    const drawn = model[key];
    return drawn && drawn.state === 'uniform' ? drawn.value : 0;
  };
  const at = () => ({ x: pair('x'), y: pair('y') });
  const extent = () => ({ w: pair('w'), h: pair('h') });

  const grid = el('div', 'velm-inspect-grid');
  if (model.x) {
    numberField(ctx, grid, {
      label: 'X',
      aria: 'X position in world units',
      value: model.x.state === 'uniform' ? model.x.value : '',
      enabled: place.enabled && pairable,
      why: placeWhy,
      commit: (n) => ctx.transform({ position: { x: n, y: at().y } }),
    });
  }
  if (model.y) {
    numberField(ctx, grid, {
      label: 'Y',
      aria: 'Y position in world units',
      value: model.y.state === 'uniform' ? model.y.value : '',
      enabled: place.enabled && pairable,
      why: placeWhy,
      commit: (n) => ctx.transform({ position: { x: at().x, y: n } }),
    });
  }
  if (model.w) {
    numberField(ctx, grid, {
      label: 'W',
      aria: 'Width in world units',
      value: model.w.state === 'uniform' ? model.w.value : '',
      enabled: size.enabled && sizeable,
      why: sizeWhy,
      commit: (n) => ctx.transform({ size: { w: n, h: extent().h } }),
    });
  }
  if (model.h) {
    numberField(ctx, grid, {
      label: 'H',
      aria: 'Height in world units',
      value: model.h.state === 'uniform' ? model.h.value : '',
      enabled: size.enabled && sizeable,
      why: sizeWhy,
      commit: (n) => ctx.transform({ size: { w: extent().w, h: n } }),
    });
  }
  if (grid.children.length) body.append(grid);

  // ⚠ The read-only box, and it earns its row precisely when the four fields above cannot be
  // typed into. A multi-selection greys all four, and a section of four dead boxes reporting
  // nothing is worse than no section — this is the line that still answers *how big is this*.
  // Drawn only then, so a single item is not told its own size twice.
  if (model.bounds && !(pairable && sizeable)) {
    const control = row(body, 'Selection');
    const box = model.bounds;
    control.append(el('span', 'velm-inspect-readout', num1(box.w) + ' x ' + num1(box.h)));
  }

  if (model.rotation) {
    // Rotation is the one geometry verb that carries a single number, so it stays live for a
    // multi-selection where X, Y, W and H cannot.
    const control = row(body, 'Rotation');
    const can = gate(ctx, 'rotation', 'transform');
    numberField(ctx, control, {
      label: '',
      aria: 'Rotation in degrees, clockwise',
      value: model.rotation.state === 'uniform' ? model.rotation.value : '',
      enabled: can.enabled,
      why: can.why,
      commit: (n) => ctx.transform({ rotation: n }),
    });
    if (isMixed(model.rotation)) mixedTag(control);
  }
}

function header(ctx, body, model) {
  const head = el('div', 'velm-inspect-head');
  // ⚠ `textContent` on a string built from document data. `headlineOf` composes it from a
  // count and a list of kind tags, and an unknown tag is printed as itself — so a board can
  // put a string of its own choosing on this line, and it must land as text.
  head.append(el('span', 'velm-inspect-headline', headlineOf(model)));

  if (model.count) {
    // All of them, not some: a mixed lock is not locked, so the button offers Lock and
    // locking every one of them is the result. `style.rs` reaches locked items with this one
    // verb on purpose — it is the way out, and gating it on the lock would be a one-way door.
    const locked = model.locked && model.locked.state === 'uniform' && model.locked.value === true;
    const can = gate(ctx, 'locked', 'style');
    const button = iconButton(locked ? 'Unlock' : 'Lock', locked ? 'Unlock' : 'Lock',
      locked ? ICONS.lock : ICONS.unlock);
    button.setAttribute('aria-pressed', String(locked));
    if (!can.enabled) {
      refuse(button, can.why);
    } else {
      button.addEventListener('click', () => ctx.style({ locked: !locked }));
    }
    head.append(button);
  }

  body.append(head);
}

function render(ctx, body, model, widget) {
  // Cleared with `textContent`, which drops the children and every listener on them in one
  // statement. Anything that outlives a rebuild has to live outside this element, which is
  // why the note is a sibling rather than the last row.
  body.textContent = '';
  // Rebuilt per render rather than per control: `unsupported` describes this selection, and
  // asking the list nine times would be nine linear scans to draw one panel.
  ctx.blocked = blockedControls(model);
  header(ctx, body, model);

  if (!model.count) {
    // `properties.rs`'s own `empty_state` sentence. See the module header for why this line
    // exists at all when the desktop draws nothing: here the toggle is the only affordance,
    // and a toggle with no visible effect is indistinguishable from a broken one.
    body.append(el('div', 'velm-inspect-empty', 'Pick an object on the board'));
    return;
  }

  // A widget's own rows first: for a table, a kanban board, a mind map or a chart they are
  // what the panel was opened for, and its frame's rows are the same as any item's.
  widgetSections(ctx, body, widget);
  appearanceSection(ctx, body, model);
  textSection(ctx, body, model);
  linkSection(ctx, body, widget);
  geometrySection(ctx, body, model);
}

// ---------------------------------------------------------------------------------------
// Mounting
// ---------------------------------------------------------------------------------------

/** What the panel shows before the viewer has answered, and whenever nothing is picked. */
const NOTHING = { count: 0, headline: 'Nothing selected' };

/**
 * A widget edit with the panel's stamp on it: `scene`, the item the section was built for.
 * `caret/panel.rs` reads the stamp off the same JSON and refuses the edit when that item is
 * no longer the selection. A section built with no id sends none, and the Rust then acts on
 * whatever lone item is selected — the older, weaker rule, never a wrong one here because
 * every describe carries its `scene`.
 */
export function stamped(scene, edit) {
  return typeof scene === 'number' && Number.isFinite(scene) ? { ...edit, scene } : { ...edit };
}

const FOCUSABLE = 'button, input, select, textarea';

/** How to find `node` again after a rebuild: its key, or its place among the controls. */
function focusMarkOf(body, node) {
  if (node.dataset && node.dataset.velmKey) return { key: node.dataset.velmKey };
  const index = Array.from(body.querySelectorAll(FOCUSABLE)).indexOf(node);
  return index >= 0 ? { index, tag: node.tagName } : null;
}

/** Gives focus back to the rebuilt control `mark` names, if there is one that can take it. */
function refocus(body, mark) {
  let target = null;
  if (mark.key !== undefined) {
    // Compared in JavaScript rather than spliced into a selector: a key carries a card's or
    // an idea's id, and an id is not something to build a CSS selector out of.
    target = Array.from(body.querySelectorAll('[data-velm-key]'))
      .find((node) => node.dataset.velmKey === mark.key) || null;
  } else {
    const node = body.querySelectorAll(FOCUSABLE)[mark.index];
    if (node && node.tagName === mark.tag) target = node;
  }
  if (target && !target.disabled) target.focus({ preventScroll: true });
}

/**
 * What a write verb answered.
 *
 * ⚠ **The contract is an empty string, or the reason.** `lib.rs`'s `style_selection` and
 * `transform_selection` both answer `String`: `""` when the change landed *and* when it was a
 * legitimate no-op (`Ok(0)`), and otherwise a sentence meant to be put in front of the reader
 * — `Err(why)` from `apply_style`, `"the board is not ready"`, or `"that is not a style
 * change: …"` when the JSON this file produced did not parse.
 *
 * That last one is why a non-empty answer must never be swallowed: it is the only way a wire
 * shape this panel got wrong can be *seen* rather than felt as a control that quietly does
 * nothing. An earlier draft of this function ignored strings it could not classify, on the
 * reasoning that a module answering `"ok"` should not raise a false alarm. The reasoning was
 * sound and the contract is the opposite of what it assumed — which is the whole argument for
 * reading `lib.rs` rather than recalling it.
 *
 * A number and a `{"applied":…,"reason":…}` object are also understood, so that a future
 * wrapper changing shape degrades to silence rather than to a wrong sentence.
 */
function readReply(result) {
  if (result === null || result === undefined) return { reason: '' };
  if (typeof result === 'number') return { reason: '' };
  if (typeof result === 'object') {
    if (typeof result.applied === 'string') {
      return { reason: result.applied === 'unsupported' ? String(result.reason || '') : '' };
    }
    return { reason: '' };
  }
  const text = String(result).trim();
  // The success case, and the most common one. An early-out rather than a guard: the
  // fall-through at the bottom answers `{ reason: '' }` for an empty string too, which the
  // A/B confirmed by breaking this line and watching nothing go red. It is kept because it
  // is the branch taken on every successful edit and reading it first says so.
  if (text === '') return { reason: '' };
  if (/^-?\d+$/.test(text)) return { reason: '' };
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && typeof parsed.applied === 'string') {
        return { reason: parsed.applied === 'unsupported' ? String(parsed.reason || '') : '' };
      }
    } catch (error) {
      // Not JSON after all. It is still a sentence, and it falls through to being shown.
    }
  }
  return { reason: text };
}

/**
 * Take down whatever is mounted. Safe to call when nothing is.
 *
 * Exported because the page may want it — `index.html` hides the canvas to show the board
 * list, and a properties panel floating over a list of boards is chrome describing something
 * that is not on screen.
 */
export function unmountInspector() {
  if (!mounted) return;
  // ⚠ The flag first. The poll is a `setTimeout` chain, so one tick may already be scheduled
  // when the timer is cleared — `chrome.js` records the same trap, where a second mount left
  // the first one's timer writing into a span that had been removed from the document.
  mounted.live = false;
  if (mounted.timer) window.clearTimeout(mounted.timer);
  if (mounted.toastTimer) window.clearTimeout(mounted.toastTimer);
  if (mounted.unlisten) mounted.unlisten();
  mounted.panel.remove();
  mounted.toggle.remove();
  mounted.toast.remove();
  mounted = null;
}

/**
 * Mount the properties panel and wire it to the wasm module.
 *
 * `mod` is the module namespace object — the same one `index.html` holds as `velm`. Which
 * controls are live is decided by which functions it actually exports, so this file can ship
 * before the write verbs do and every control it draws either works or says why it does not.
 *
 * Options:
 *   - `canvas`   the board's canvas, for insertion order. Required.
 *   - `open`     whether the panel starts open. **Defaults to false**, matching the desktop,
 *                where the panel is off until it is asked for.
 *
 * Returns the panel element, or `null` when there is no canvas or the module cannot describe
 * a selection at all — in which case nothing is drawn, not even the toggle. A switch for a
 * panel that can never fill is the same broken promise as a button that throws.
 */
export function mountInspector(mod, { canvas, open = false } = {}) {
  if (!mod || !canvas) return null;
  if (typeof mod.selection_summary !== 'function') return null;

  // ⚠ Idempotent, for `chrome.js`'s reason: a second call would otherwise stack a second
  // panel and a second poll, and two polls on one module is twice the work to show one thing.
  unmountInspector();
  ensureStyle();

  const canStyle = typeof mod.style_selection === 'function';
  const canTransform = typeof mod.transform_selection === 'function';
  // The structured widgets' and link cards' verbs (`caret/panel.rs`), each optional on its
  // own like the two above: a build with the describe but no edit draws the sections greyed,
  // with the export's name on every control.
  const canDescribe = typeof mod.velm_widget_describe === 'function';
  const canWidget = typeof mod.velm_widget_edit === 'function';
  const canFocus = typeof mod.velm_widget_focus === 'function';
  const canLinkMode = typeof mod.velm_link_mode === 'function';
  const canNotice = typeof mod.velm_caret_notice === 'function';

  const toggle = el('button', 'velm-inspect-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-label', 'Properties');
  toggle.title = 'Properties: what is selected, and its size, colour and position';
  toggle.innerHTML = svg(ICON_PANEL);

  const panel = el('div', PANEL_CLASS);
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', 'Properties');
  const body = el('div', 'velm-inspect-body');
  const note = el('div', 'velm-inspect-note');
  // Announced: it appears only when something the reader just did did not happen, which is
  // exactly the class of change worth interrupting for. The selection readout is not
  // announced, for `chrome.js`'s zoom-readout reason — it changes constantly.
  note.setAttribute('aria-live', 'polite');
  note.hidden = true;
  panel.append(body, note);

  // The caret's notices — *Branch folded*, *a kanban board keeps its last column* — answer
  // keys pressed on the board, so they cannot wait for a panel that is off by default: they
  // get a toast of their own, outside the panel. `role="status"` is a polite live region.
  const toast = el('div', 'velm-inspect-toast');
  toast.setAttribute('role', 'status');
  toast.hidden = true;

  const session = {
    live: true,
    open: Boolean(open),
    toggle,
    panel,
    body,
    note,
    noteText: '',
    /// The summary string the model was parsed from. The comparison key, never re-parsed.
    raw: null,
    /// The summary and widget strings the DOM was *built* from (`currentKey`). Behind them
    /// while a field has focus, which is the whole of the deferred-rebuild rule.
    built: null,
    model: NOTHING,
    /// `velm_widget_describe`'s string and its parse: the second half of the rebuild key.
    /// `'null'` and `null` whenever there is nothing to describe or the panel is closed.
    widgetRaw: 'null',
    widget: null,
    timer: null,
    toast,
    toastTimer: 0,
    /// Set when the viewer threw: the poll is over, and nothing may restart it.
    stopped: false,
    /// A pointer went down inside the panel and has not come up: see `release`.
    pressing: false,
    /// The control somebody has changed and not yet committed: see `typingInside`.
    editing: null,
    /// Set while a press is replayed on the rebuilt panel, so the replay is not replayed.
    replaying: false,
    /// Takes the window-level listeners down again; `unmountInspector` calls it.
    unlisten: null,
  };
  mounted = session;

  const setNote = (text) => {
    if (session.noteText === text) return;
    session.noteText = text;
    note.textContent = text;
    note.hidden = !text;
  };

  /**
   * Whether the reader is part-way through changing a control in the panel — the one state a
   * rebuild may not interrupt.
   *
   * ⚠ **A control with something uncommitted in it defers the rebuild; a focused one does
   * not.** The rule exists so that a rebuild does not replace the `<input>` somebody's
   * fingers are in. Deferring for any focused control — which is what a click leaves behind
   * in Chrome — kept the panel showing the old state after every press until focus happened
   * to leave it: *Add row* added a row the panel did not show. Deferring for any focused
   * *field* did the same after Enter: a card's words committed and the card picker went on
   * naming the card by its old words until the reader clicked away. So the panel tracks the
   * change instead (`mark`, below): an `input` or a composition marks the control, and its
   * commit — Enter, Escape, `change`, leaving it — clears the mark. `draw` hands focus back
   * to the rebuilt control, so a reader who pressed Enter in X is still in X.
   */
  const typingInside = () => {
    const active = document.activeElement;
    return Boolean(active) && active === session.editing && body.contains(active);
  };

  /// The next tick now rather than in 150ms: after a press, the panel shows the press.
  const soon = () => {
    if (!session.live || session.stopped) return;
    window.clearTimeout(session.timer);
    session.timer = window.setTimeout(tick, 0);
  };

  const showNotice = (text) => {
    toast.textContent = text;
    toast.hidden = false;
    // Restart the entrance for a second notice in a row, as status.js's toast does.
    toast.style.animation = 'none';
    void toast.offsetWidth;
    toast.style.animation = '';
    window.clearTimeout(session.toastTimer);
    session.toastTimer = window.setTimeout(() => {
      toast.hidden = true;
    }, NOTICE_MS);
  };

  /**
   * Runs one write verb and reports what came back.
   *
   * Called by name rather than through a saved reference, so the module stays the receiver.
   * Every call is guarded: a throw here must become a sentence in the panel, not a dead page
   * — `panic = "abort"` poisons a wasm module, so the frame where the client is *most*
   * broken is the frame where an unguarded call would say the least.
   */
  const call = (name, argument) => {
    let result;
    try {
      result = mod[name](argument);
    } catch (error) {
      setNote('That edit could not be applied: ' + String(error));
      session.built = null;
      soon();
      return;
    }
    const answer = readReply(result);
    // A reason nobody is shown is a reason nobody has. The widget verbs answer in clauses —
    // *a table keeps at least one row* — so the first letter is raised for the note.
    setNote(capitalised(answer.reason));
    // ⚠ **Rebuilt after every write, refused or not.** `Ok(0)` — a legitimate no-op — answers
    // with the same empty string a successful edit does, so the panel cannot tell from the
    // reply whether the number it is showing is the number the document now holds. Forcing
    // the next tick to redraw from the summary is what makes the panel agree with the board
    // in both cases, and it costs one rebuild per edit rather than one per frame. The focus
    // guard still applies, so a field the reader is still in is not yanked out from under
    // them.
    session.built = null;
    soon();
  };

  const ctx = {
    canStyle,
    canTransform,
    /// Which controls this selection may not use, and why. Replaced on every render from the
    /// summary's own `unsupported` list; a Map so a control asks once.
    blocked: new Map(),
    stampNow: () => stampOf(session.model),
    /// The latest summary the poll has read, which is **not** the one the DOM was built from
    /// whenever a field has focus. `geometrySection` needs it: see the note on `pair`.
    live: () => session.model,
    note: setNote,
    // Externally tagged, which is serde's default and what `StyleEdit`/`Transform` deserialise
    // from: `{"fill":{"hex":"#ff0000","alpha":255}}`, `{"fill":null}`, `{"locked":true}`,
    // `{"position":{"x":100,"y":40}}`. The panel writes the variant name as the single key.
    style: (edit) => {
      if (!canStyle) return;
      call('style_selection', JSON.stringify(edit));
    },
    transform: (edit) => {
      if (!canTransform) return;
      call('transform_selection', JSON.stringify(edit));
    },
    canWidget,
    canFocus,
    canLinkMode,
    /// Rebuild from the model at the next tick: for a control whose own value was refused
    /// before it was sent, so it shows the document again rather than the typo.
    redraw: () => {
      session.built = null;
      soon();
    },
    /// One `WidgetEdit`, stamped with the item the section was built for. `panel.rs` refuses
    /// it when that is no longer the selection.
    widget: (scene, edit) => {
      if (!canWidget) return;
      call('velm_widget_edit', JSON.stringify(stamped(scene, edit)));
    },
    /// Points the per-field controls at a cell, card or idea: `{cell:[r,c]}`, `{card:id}`,
    /// `{node:key}` — `caret/model.rs`'s `part_json` names.
    focusPart: (scene, part) => {
      if (!canFocus) return;
      let found = false;
      try {
        found = Boolean(mod.velm_widget_focus(JSON.stringify(stamped(scene, { part }))));
      } catch (error) {
        setNote('That could not be chosen: ' + String(error));
      }
      if (!found) setNote('That is no longer there to choose: the selection or the widget changed.');
      session.built = null;
      soon();
    },
    linkMode: (mode) => {
      if (!canLinkMode) return;
      call('velm_link_mode', mode);
    },
  };

  // ⚠ **The lock rides on `style_selection`, and there is deliberately no second door.**
  // `StyleEdit::Locked` is the padlock in `style.rs`, and it is the one edit that reaches
  // locked items — because it is the way out. A separate `lock_selection` export would be a
  // second answer to one question, which is feedback 40's shape.

  /**
   * Re-reads `velm_widget_describe` — only while the panel is open and the selection could be
   * a widget or a link card (`mayDescribe`, for its cost). Answers whether the reading
   * changed; a busy viewer keeps the last one, as the summary's `busy` does.
   */
  const readWidget = () => {
    let key = 'null';
    let model = null;
    if (canDescribe && session.open && mayDescribe(session.model)) {
      let raw = null;
      try {
        raw = mod.velm_widget_describe();
      } catch (error) {
        raw = null;
      }
      const reading = readWidgetReply(raw);
      if (reading.busy) return false;
      key = reading.key;
      model = reading.model;
    }
    if (key === session.widgetRaw) return false;
    session.widgetRaw = key;
    session.widget = model;
    return true;
  };

  /// What the DOM is built from: the summary and the widget's reading, both.
  const currentKey = () => session.raw + '\u0001' + session.widgetRaw;

  const draw = () => {
    // Which control had focus, so the rebuilt one can have it back — by its key, or failing
    // that by its place among the panel's controls. A keyboard reader pressing *Add row* five
    // times should not have to tab back to it after each.
    const active = document.activeElement;
    const restore = active && active !== body && body.contains(active)
      ? focusMarkOf(body, active) : null;
    session.built = currentKey();
    render(ctx, body, session.model, session.widget);
    if (restore) refocus(body, restore);
  };

  const setOpen = (next) => {
    session.open = Boolean(next);
    toggle.setAttribute('aria-pressed', String(session.open));
    panel.hidden = !session.open;
    // Rebuilt on the way in rather than kept warm while hidden: a hidden panel that keeps
    // re-rendering is the idle cost the Agent Canvas's own `is_empty()` early-out exists to
    // refuse, and the state it would be preserving is a form nobody is looking at.
    if (session.open) {
      readWidget();
      draw();
    }
  };
  toggle.addEventListener('click', () => setOpen(!session.open));
  setOpen(session.open);

  /**
   * Reads the summary, then the widget's description, into the session — the DOM is `draw`'s.
   * Answers `'ok'`; `'busy'` when a frame held the viewer, and the last readings stand; or
   * `'stopped'` once the viewer has thrown.
   */
  const readAll = () => {
    if (session.stopped) return 'stopped';
    let raw;
    try {
      raw = mod.selection_summary();
    } catch (error) {
      // ⚠ No reschedule. A wasm module that throws once throws for ever — `panic = "abort"`
      // poisons it — so asking again every 150ms for the life of the tab is noise on a page
      // that has already said everything it can. `chrome.js`'s sync tick does the same.
      setNote('The viewer stopped answering: ' + String(error));
      session.stopped = true;
      return 'stopped';
    }

    let key = null;
    let model = null;
    if (raw === null || raw === undefined) {
      key = 'none';
      model = NOTHING;
    } else if (typeof raw === 'object') {
      // Tolerated for a module that hands back a real object rather than a string. The key
      // still has to be a string, because that is what the cheap comparison is.
      try {
        key = JSON.stringify(raw);
        model = raw;
      } catch (error) {
        key = null;
      }
    } else {
      const text = String(raw);
      if (text === 'busy') {
        // A frame holds the viewer borrowed. Keep the last reading rather than blanking it —
        // a panel that empties for one tick in the middle of a gesture is worse than one that
        // is 150ms stale, and it is the same rule `chrome.js` applies to the zoom readout.
        return 'busy';
      }
      if (text === 'none' || text === '') {
        key = 'none';
        model = NOTHING;
      } else {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object') {
            key = text;
            model = parsed;
          }
        } catch (error) {
          key = null;
        }
      }
      // ⚠ **`{}` is not an empty selection.** It is `with_viewer`'s default, answered when
      // the board is not ready *or* when a frame already holds the viewer borrowed — so on a
      // busy frame this is what a poll gets. A real empty selection is `Summary::empty()`,
      // which carries `count: 0`; the missing key is the discriminator, and without it the
      // panel would blank itself for one tick every time a poll landed mid-render, which
      // reads as flicker rather than as an answer. Keeping the last reading is the same rule
      // `chrome.js` applies to the zoom readout, and the same one `busy` gets above.
      if (model && typeof model.count !== 'number') return 'busy';
    }

    if (key !== null && key !== session.raw) {
      session.raw = key;
      session.model = model;
      // A new summary is a new situation, so a stale refusal goes with it.
      setNote('');
    }
    // The widget's reading, after the summary it is gated on. A changed widget is a new
    // situation too — the caret typed into it, or a collaborator changed it.
    if (readWidget()) setNote('');
    return 'ok';
  };

  const tick = () => {
    if (!session.live) return;
    const reading = readAll();
    if (reading === 'stopped') return;
    if (reading === 'busy') {
      session.timer = window.setTimeout(tick, POLL_MS);
      return;
    }

    if (canNotice) {
      let notice = '';
      try {
        notice = String(mod.velm_caret_notice() || '');
      } catch (error) {
        notice = '';
      }
      if (notice) showNotice(capitalised(notice));
    }

    // ⚠ **The model is updated above whatever happens; only the DOM write waits.** That split
    // is what makes the commit stamp honest: a field that has been focused for ten seconds
    // still gets to ask what the selection is *now*, and drop an edit aimed at what it was.
    if (session.open && currentKey() !== session.built && !typingInside() && !session.pressing) {
      draw();
    }

    session.timer = window.setTimeout(tick, POLL_MS);
  };

  // --- The three rules that keep a press on the control it was aimed at --------------------

  /// Marks the control somebody is changing; `typingInside` defers the rebuild while it is
  /// focused. A colour swatch is marked when it is opened: its picker is a window the page
  /// does not see, and a rebuild under it would take the swatch it answers to away.
  const mark = (event) => {
    const target = event.target;
    if (target instanceof Element && body.contains(target)) session.editing = target;
  };
  /// Its commit — or its abandonment — clears the mark, and the next tick may rebuild.
  ///
  /// Not a `focusout` the *page* had, though: the window losing focus — to the swatch's own
  /// picker, or to another application — blurs the control too, and the control is still the
  /// one being changed when the reader comes back.
  const settleEditing = (event) => {
    if (event.target !== session.editing) return;
    if (event.type === 'focusout' && !document.hasFocus()) return;
    session.editing = null;
    soon();
  };
  body.addEventListener('input', mark, true);
  body.addEventListener('compositionstart', mark, true);
  body.addEventListener('click', (event) => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'color') mark(event);
  }, true);
  // Bubbling, so the control's own listener — the commit — has run first.
  body.addEventListener('change', settleEditing);
  body.addEventListener('focusout', settleEditing);
  body.addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' && !event.isComposing) || event.key === 'Escape') {
      settleEditing(event);
    }
  });

  // ⚠ **No rebuild under a held pointer.** A press is two events: the control that took the
  // `pointerdown` must still be in the document at `pointerup`, or the browser sends the
  // `click` to whatever is there instead — and a rebuild in between puts a *new* button
  // there. It happened on the commonest path through the panel: words typed into a field,
  // then a button pressed. The press takes focus, the field commits on blur, the commit
  // changes the board, and the next tick — a few milliseconds later, well inside a human
  // click — rebuilt the panel under the pointer and the press went nowhere. A synthesised
  // click is too quick to show it; a hand is not. The rebuild waits for the release
  // instead, and is asked for straight after it: a `setTimeout` from `pointerup` runs after
  // the `click` the same release dispatches.
  //
  // Released on a `<select>`'s `change` as well, because its list is a native window that
  // eats the `pointerup`; and on any pointer seen with no button down, for the list closed
  // with Escape, which sends neither. **Only a select's**: a text field's `change` is the
  // commit its blur makes *during* the press — the very event this rule exists to wait out.
  const release = () => {
    if (!session.pressing) return;
    session.pressing = false;
    soon();
  };
  panel.addEventListener('pointerdown', () => {
    session.pressing = true;
  }, true);
  panel.addEventListener('pointermove', (event) => {
    if (event.buttons === 0) release();
  });
  panel.addEventListener('change', (event) => {
    if (event.target instanceof HTMLSelectElement) release();
  }, true);
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', release);
  session.unlisten = () => {
    window.removeEventListener('pointerup', release, true);
    window.removeEventListener('pointercancel', release, true);
    window.removeEventListener('blur', release);
  };

  /// The keyed control `key` names, in the panel as it is drawn now.
  const findKeyed = (key) => Array.from(body.querySelectorAll('[data-velm-key]'))
    .find((node) => node.dataset.velmKey === key) || null;

  /**
   * ⚠ **A press on a panel drawn from an older board is replayed on the panel drawn from this
   * one.** A section's controls hold what they act on — *this card is third in To do* — from
   * the reading they were built from, and the rule above means the reading can be a press
   * old. The board may have moved on since: the commit of the field just left, or a
   * collaborator's edit while a field was being typed in. Acting on the old reading moved a
   * card *up* back into the column it had just left; measured in Chrome 158.
   *
   * So a press on a keyed control first reads the board afresh. When the panel is behind, it
   * is rebuilt and the press is handed to the control with the same key — the same verb on
   * the same card, column or cell, computed from what the board holds now. A control the
   * rebuilt panel does not have, or greys, takes nothing: the reader sees the fresh panel and
   * chooses again. Text fields are not replayed; see `docs/embed/vf2.md` for the one race
   * that leaves.
   */
  const replayFresh = (event, control, act) => {
    if (session.replaying || !session.open || !body.contains(control)) return;
    if (readAll() !== 'ok' || currentKey() === session.built) return;
    event.stopPropagation();
    event.preventDefault();
    const key = control.dataset.velmKey;
    draw();
    const fresh = findKeyed(key);
    if (!fresh || fresh.disabled) return;
    session.replaying = true;
    try {
      act(fresh);
    } finally {
      session.replaying = false;
    }
  };
  body.addEventListener('click', (event) => {
    const control = event.target instanceof Element
      ? event.target.closest('button[data-velm-key]') : null;
    if (!control) return;
    replayFresh(event, control, (fresh) => {
      if (fresh instanceof HTMLButtonElement) fresh.click();
    });
  }, true);
  body.addEventListener('change', (event) => {
    const control = event.target;
    if (!(control instanceof HTMLSelectElement) || !control.dataset.velmKey) return;
    const value = control.value;
    replayFresh(event, control, (fresh) => {
      if (!(fresh instanceof HTMLSelectElement)) return;
      const option = Array.from(fresh.options).find((choice) => choice.value === value);
      if (!option || option.disabled) return;
      fresh.value = value;
      fresh.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }, true);

  // ⚠ Scheduled, not called. `chrome.js` pays for this exact line: calling the first tick
  // here runs it before the panel is in the document, so a throw on that tick left no panel
  // at all — with `mounted` already set, so the retry removed something that was never
  // inserted.
  session.timer = window.setTimeout(tick, 0);

  // After the canvas and with no `z-index`: a positioned element paints above a static canvas
  // on DOM order alone, and `#velm-status` and `#velm-library`, declared later in the page,
  // then paint above this. That is the order worth having — the board list covers the panel
  // rather than the panel floating over a list of boards.
  canvas.insertAdjacentElement('afterend', panel);
  canvas.insertAdjacentElement('afterend', toggle);
  canvas.insertAdjacentElement('afterend', toast);
  return panel;
}
