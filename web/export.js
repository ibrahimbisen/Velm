// Export, from a browser tab: PNG, PDF, SVG, CSV and the `.velm` backup.
//
// The desktop's Board ▸ Export submenu has five rows — *PNG image…*, *PDF…*, *SVG…*,
// *Spreadsheet (CSV)…*, *Board backup (.velm)…* (`vellum-ui` `command.rs`) — and writes each file
// beside the board with no dialog. A tab has no "beside the board", so the five are one dialog
// that hands the browser a file, and the dialog is also where the choices the desktop makes for
// you can be made: **what** (the whole board or the selection — the desktop's own rule, the
// selection when there is one, is the default), and for a picture its **size** and **ground**.
//
// What does the work, so a reader knows where to look when a file is wrong:
//
//   PNG    `crates/vellum-web/src/download/raster.rs`: the board's own renderer draws it in tiles
//          (`vellum_io::tiles`, the desktop's 8,192-a-side and 20-megapixel caps), and this file
//          stitches the rows and encodes them (`png.js`). Pictures are decoded here at the size
//          each tile draws them and handed in, because the screen's textures are sized for the
//          screen.
//   PDF    `download/vector.rs` over `vellum-export`, exactly the desktop's writer. A PDF is one
//   SVG    page per frame, as on the desktop. Pictures are fetched from the blob store and
//          embedded as they are; a PDF also gets the bundled font when the words need it (the
//          desktop's Helvetica writes `?` for everything past Latin-1).
//   CSV    `vellum_io::sheet`, the desktop's rows byte for byte.
//   .velm  `Board::to_bytes`, the desktop's backup.
//
// Words before any of it (QA-12, `prepareGlyphs`): a tab's engine holds Inter only, and the
// machine's faces for every other script and for emoji come from velmd as the board's words
// ask for them (`fonts.js`). The screen heals on the next frame; a file is written once, so the
// first PNG of words not yet on screen drew NO GLYPH boxes. A PNG, PDF or SVG now first asks for
// every face its words need — off-screen widgets, chart categories, mind maps, kanban cards and
// table cells included (`velm_export_glyphs`) — and waits for them (`fonts.js` `settle`, at most
// `FONT_WAIT_MS`). Characters that would still be boxes are named in the toast, with why, in the
// error tone. A PDF line its writer cannot set (Arabic, CJK, Thai, emoji: no font it embeds has
// them, and it neither shapes nor reorders) is drawn as a picture by the tab's own engine.
//
// Also here, because the three VG modules ship as one set: the small kit of dialog parts,
// buttons and messages that `history.js` and `import.js` build with (`velm-io-*` classes). It is
// one stylesheet, so VH restyles all three surfaces in one place.
//
// Rules this file keeps with the rest of `web/`: board text (titles, words) only ever reaches the
// DOM through `textContent`; every colour is a `var(--velm-*)` from `tokens.css`; in a host the
// token is `null` and every request is authorised by `embed.js` — no `?token=` is ever built here
// (the standalone page's `blobSuffix` is the viewer's own, passed through as the screen uses it);
// and every call into the wasm module is guarded, because `panic = "abort"` makes a module that
// threw once throw for ever.

import { PngWriter } from './png.js';

const STYLE_ID = 'velm-io-style';

/** How many frames a busy board is waited for before the page gives up and says so. */
const RETRIES = 40;

/** The screen's texture ceiling (`raster.rs` `PICTURE_CEILING`): a picture is never sharper. */
export const PICTURE_CEILING = 2048;

/** A picture a PDF cannot carry as a file is decoded to pixels no larger than this a side. */
const PDF_PIXEL_CEILING = 3072;

/** Pictures fetched at once for a PDF or an SVG. */
const FETCH_CONCURRENCY = 4;

/** Decoded pictures kept between PNG tiles, in bytes: a picture spanning tiles decodes once. */
const DECODED_BUDGET = 64 * 1024 * 1024;

const REMEMBER_KEY = 'velm.export';

/** The five formats, in the desktop's order and with its names. */
export const FORMATS = Object.freeze([
  { id: 'png', name: 'PNG image', extension: 'png', media: 'image/png',
    hint: 'A picture of the board, as it looks.' },
  { id: 'pdf', name: 'PDF', extension: 'pdf', media: 'application/pdf',
    hint: 'One page per frame, ready to print or share.' },
  { id: 'svg', name: 'SVG', extension: 'svg', media: 'image/svg+xml',
    hint: 'Shapes and text as vectors, for another editor.' },
  { id: 'csv', name: 'Spreadsheet (CSV)', extension: 'csv', media: 'text/csv;charset=utf-8',
    hint: 'One row per item: kind, position, size and text.' },
  { id: 'velm', name: 'Board backup (.velm)', extension: 'velm', media: 'application/octet-stream',
    hint: 'The whole board and its history, to keep or restore.' },
]);

const formatOf = (id) => FORMATS.find((format) => format.id === id) || FORMATS[0];

export const PNG_SCALES = Object.freeze([1, 2, 3, 4]);

// ─────────────────────────────────────────────────────────────────────── the kit

const CSS = `
/* The export, history and import surfaces (export.js, history.js, import.js). Every value is a
   token from tokens.css; the classes are structural, and VH may restyle them freely. */
.velm-io-dialog {
  width: min(460px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  box-sizing: border-box;
  padding: 0;
  border: 0;
  border-radius: var(--velm-radius-lg);
  background: var(--velm-surface-raised);
  box-shadow: 0 0 0 1px var(--velm-edge), var(--velm-shadow-float);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  overflow: hidden;
}
.velm-io-dialog[data-wide] { width: min(920px, calc(100vw - 32px)); }
.velm-io-dialog::backdrop { background: var(--velm-scrim); }
.velm-io-form {
  display: flex; flex-direction: column; gap: var(--velm-space-4);
  box-sizing: border-box; max-height: calc(100vh - 32px);
  margin: 0; padding: var(--velm-space-5);
  overflow: auto;
}
.velm-io-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--velm-space-3); }
.velm-io-title {
  margin: 0; font-size: var(--velm-size-title); font-weight: var(--velm-weight-semibold);
  letter-spacing: var(--velm-tracking-tight); overflow-wrap: anywhere;
}
.velm-io-detail { margin: 0; color: var(--velm-text-secondary); overflow-wrap: anywhere; }
.velm-io-close {
  flex: none; width: var(--velm-control-sm); height: var(--velm-control-sm);
  display: inline-flex; align-items: center; justify-content: center;
  margin: calc(-1 * var(--velm-space-1)) calc(-1 * var(--velm-space-1)) 0 0; padding: 0;
  border: 0; border-radius: var(--velm-radius-sm); background: none;
  color: var(--velm-text-muted); font: inherit; cursor: default;
}
.velm-io-close svg { width: var(--velm-icon-sm); height: var(--velm-icon-sm); }
@media (hover: hover) { .velm-io-close:hover { background: var(--velm-hover); color: var(--velm-text); } }
.velm-io-section { display: flex; flex-direction: column; gap: var(--velm-space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
.velm-io-caption {
  margin: 0; padding: 0;
  color: var(--velm-text-muted); font-size: var(--velm-size-caption);
  font-weight: var(--velm-weight-semibold); letter-spacing: var(--velm-tracking-caps); text-transform: uppercase;
}
.velm-io-choices { display: flex; flex-direction: column; gap: 2px; }
.velm-io-choice {
  position: relative; display: grid; grid-template-columns: auto 1fr; column-gap: var(--velm-space-3);
  align-items: start; padding: var(--velm-space-2) var(--velm-space-3);
  border-radius: var(--velm-radius-md); cursor: default;
}
@media (hover: hover) { .velm-io-choice:hover { background: var(--velm-hover); } }
.velm-io-choice:has(input:checked) { background: var(--velm-selected); }
.velm-io-choice input { margin: 3px 0 0; accent-color: var(--velm-accent); }
.velm-io-choice input:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }
.velm-io-choice-name { font-weight: var(--velm-weight-medium); }
.velm-io-choice-hint { grid-column: 2; color: var(--velm-text-muted); font-size: var(--velm-size-meta); }
.velm-io-choice[data-disabled] { color: var(--velm-text-dim); }
.velm-io-choice[data-disabled] .velm-io-choice-hint { color: var(--velm-text-dim); }
.velm-io-row { display: flex; align-items: center; justify-content: space-between; gap: var(--velm-space-3); flex-wrap: wrap; }
.velm-io-row-label { color: var(--velm-text-secondary); }
.velm-io-seg {
  display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px;
  border-radius: var(--velm-radius-sm); background: var(--velm-field);
}
.velm-io-seg label { position: relative; display: inline-flex; }
.velm-io-seg input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; }
.velm-io-seg span {
  display: inline-flex; align-items: center; min-height: var(--velm-control-sm);
  padding: 0 var(--velm-space-3); border-radius: var(--velm-radius-xs);
  color: var(--velm-text-secondary); white-space: nowrap; font-variant-numeric: tabular-nums;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out);
}
@media (hover: hover) { .velm-io-seg input:not(:disabled):hover + span { color: var(--velm-text); } }
.velm-io-seg input:checked + span {
  background: var(--velm-surface-raised); color: var(--velm-text);
  box-shadow: 0 0 0 1px var(--velm-border), var(--velm-shadow-card);
}
.velm-io-seg input:focus-visible + span { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-io-seg input:disabled + span { color: var(--velm-text-dim); }
.velm-io-check { display: flex; align-items: flex-start; gap: var(--velm-space-2); }
.velm-io-check input { margin: 3px 0 0; accent-color: var(--velm-accent); }
.velm-io-meta { margin: 0; color: var(--velm-text-muted); font-size: var(--velm-size-meta); font-variant-numeric: tabular-nums; }
.velm-io-field {
  width: 100%; box-sizing: border-box; min-height: var(--velm-control);
  padding: 0 var(--velm-space-3); border: 0; border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text); font: inherit;
  transition: box-shadow var(--velm-duration-fast) var(--velm-ease-out);
}
/* Filled and borderless like every field in Velm; a hairline on hover, the accent ring on focus. */
.velm-io-field::placeholder { color: var(--velm-text-dim); }
@media (hover: hover) { .velm-io-field:hover:not(:focus):not(:disabled) { box-shadow: inset 0 0 0 1px var(--velm-border-strong); } }
.velm-io-field:focus { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-io-progress { display: flex; flex-direction: column; gap: var(--velm-space-1); }
.velm-io-progress[hidden] { display: none; }
.velm-io-bar { height: 4px; border-radius: var(--velm-radius-pill); background: var(--velm-field); overflow: hidden; }
.velm-io-bar > span {
  display: block; height: 100%; width: 0; border-radius: inherit; background: var(--velm-accent);
  transition: width var(--velm-duration) var(--velm-ease-out);
}
.velm-io-error { margin: 0; color: var(--velm-danger-text); overflow-wrap: anywhere; }
.velm-io-error:empty { display: none; }
.velm-io-actions { display: flex; justify-content: flex-end; align-items: center; gap: var(--velm-space-2); flex-wrap: wrap; }
.velm-io-actions .velm-io-spacer { flex: 1 1 auto; }
.velm-io-btn {
  /* The library's .btn, so a dialog's buttons are the page's buttons. */
  display: inline-flex; align-items: center; justify-content: center; gap: var(--velm-space-2);
  min-height: var(--velm-control); padding: 0 var(--velm-space-3);
  border: 0; border-radius: var(--velm-radius-sm);
  background: var(--velm-surface); color: var(--velm-text);
  box-shadow: 0 0 0 1px var(--velm-border-strong), var(--velm-shadow-card);
  font: inherit; font-weight: var(--velm-weight-medium); cursor: default; white-space: nowrap;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out);
}
@media (hover: hover) { .velm-io-btn:hover:not(:disabled) { background: var(--velm-hover); } }
.velm-io-btn:active:not(:disabled) { background: var(--velm-pressed); }
.velm-io-btn[data-kind="primary"] { background: var(--velm-accent-fill); color: var(--velm-on-accent); box-shadow: none; }
@media (hover: hover) { .velm-io-btn[data-kind="primary"]:hover:not(:disabled) { background: var(--velm-accent-fill-hover); } }
.velm-io-btn[data-kind="primary"]:active:not(:disabled) { background: var(--velm-accent-fill-hover); }
.velm-io-btn[data-kind="quiet"] { background: none; box-shadow: none; color: var(--velm-text-secondary); }
.velm-io-btn:disabled { opacity: 0.45; }
.velm-io-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  .velm-io-bar > span, .velm-io-btn, .velm-io-seg span { transition: none; }
}
`;

/** Put the kit's stylesheet on the page. Every VG surface calls it before it draws. */
export function ensureIoStyle(doc) {
  if (!doc || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

/** An element with a class, and its text when given — always as text. */
export function el(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

/** A button. `kind` is `'primary'`, `'quiet'` or nothing. */
export function makeButton(doc, label, { kind = '', onClick = null, type = 'button' } = {}) {
  const button = el(doc, 'button', 'velm-io-btn', label);
  button.type = type;
  if (kind) button.dataset.kind = kind;
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

let serial = 0;
const uniqueName = (prefix) => `${prefix}-${Date.now().toString(36)}-${(serial += 1)}`;

/**
 * A segmented control made of real radio buttons, so the arrow keys and a screen reader work
 * with no code of their own. Answers `{ node, value(), set(v), enable(v, on, title) }`.
 */
export function makeSegmented(doc, { label, options, value, onChange }) {
  const node = el(doc, 'div', 'velm-io-seg');
  node.setAttribute('role', 'radiogroup');
  node.setAttribute('aria-label', label);
  const name = uniqueName('velm-io-seg');
  const items = new Map();
  for (const option of options) {
    const item = el(doc, 'label');
    const input = doc.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = String(option.value);
    input.checked = option.value === value;
    input.addEventListener('change', () => {
      if (input.checked && onChange) onChange(option.value);
    });
    if (option.title) item.title = option.title;
    item.append(input, el(doc, 'span', '', option.label));
    node.append(item);
    items.set(option.value, { item, input });
  }
  return {
    node,
    value() {
      for (const [key, { input }] of items) if (input.checked) return key;
      return null;
    },
    set(next) {
      const entry = items.get(next);
      if (entry) entry.input.checked = true;
    },
    enable(key, on, title = '') {
      const entry = items.get(key);
      if (!entry) return;
      entry.input.disabled = !on;
      entry.item.title = title;
    },
  };
}

/** A captioned section: `{ node, body }`. */
export function makeSection(doc, caption) {
  const node = el(doc, 'div', 'velm-io-section');
  if (caption) node.append(el(doc, 'p', 'velm-io-caption', caption));
  return { node, body: node };
}

/** A label on the left and a control on the right. */
export function makeRow(doc, label, control) {
  const row = el(doc, 'div', 'velm-io-row');
  row.append(el(doc, 'span', 'velm-io-row-label', label), control);
  return row;
}

const CLOSE_ICON = 'M5 5l10 10M15 5L5 15';

function closeIcon(doc) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  const path = doc.createElementNS(ns, 'path');
  path.setAttribute('d', CLOSE_ICON);
  svg.append(path);
  return svg;
}

/**
 * A modal dialog: title, optional detail, a body to fill, an error line and a row of actions.
 *
 * Answers `{ node, form, body, actions, setError, close, closed }`. `onClose()` runs once, however
 * it closes; `canClose()` may answer `false` to keep it open (Escape included). The `<form>` is
 * never submitted — the page's policy says `form-action 'none'` — so `onSubmit` runs instead.
 */
export function openDialog(doc, { title, detail = '', wide = false, onClose = null, canClose = null, onSubmit = null }) {
  ensureIoStyle(doc);
  const opener = doc.activeElement;
  const node = el(doc, 'dialog', 'velm-io-dialog');
  if (wide) node.dataset.wide = '';
  const form = el(doc, 'form', 'velm-io-form');
  form.noValidate = true;
  const head = el(doc, 'div', 'velm-io-head');
  const titles = el(doc, 'div');
  const heading = el(doc, 'h2', 'velm-io-title', title);
  heading.id = uniqueName('velm-io-title');
  node.setAttribute('aria-labelledby', heading.id);
  titles.append(heading);
  const detailLine = el(doc, 'p', 'velm-io-detail', detail);
  if (!detail) detailLine.hidden = true;
  titles.append(detailLine);
  const closer = el(doc, 'button', 'velm-io-close');
  closer.type = 'button';
  closer.setAttribute('aria-label', 'Close');
  closer.title = 'Close (Esc)';
  closer.append(closeIcon(doc));
  head.append(titles, closer);
  const body = el(doc, 'div', 'velm-io-section');
  const error = el(doc, 'p', 'velm-io-error');
  error.setAttribute('role', 'alert');
  const actions = el(doc, 'div', 'velm-io-actions');
  form.append(head, body, error, actions);
  node.append(form);
  doc.body.append(node);

  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  let done = false;
  const close = (force = false) => {
    if (done) return;
    if (!force && canClose && canClose() === false) return;
    done = true;
    try {
      if (node.open) node.close();
    } catch {
      /* closed already */
    }
    node.remove();
    if (onClose) {
      try {
        onClose();
      } catch (problem) {
        console.error(problem);
      }
    }
    if (opener && typeof opener.focus === 'function' && opener.isConnected) {
      try {
        opener.focus({ preventScroll: true });
      } catch {
        /* nothing to return to */
      }
    }
    resolveClosed();
  };
  closer.addEventListener('click', () => close());
  node.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (onSubmit) onSubmit();
  });
  if (typeof node.showModal === 'function') node.showModal();
  else node.setAttribute('open', '');
  return {
    node,
    form,
    body,
    actions,
    setDetail(text) {
      detailLine.textContent = text || '';
      detailLine.hidden = !text;
    },
    setError(text) {
      error.textContent = text ? String(text) : '';
    },
    close,
    closed,
  };
}

/** A progress line: `{ node, set(fraction, words), hide() }`. */
export function makeProgress(doc) {
  const node = el(doc, 'div', 'velm-io-progress');
  node.hidden = true;
  const bar = el(doc, 'div', 'velm-io-bar');
  const fill = el(doc, 'span');
  bar.append(fill);
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const words = el(doc, 'p', 'velm-io-meta');
  words.setAttribute('aria-live', 'polite');
  node.append(bar, words);
  return {
    node,
    set(fraction, text) {
      node.hidden = false;
      const percent = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
      fill.style.width = `${percent}%`;
      bar.setAttribute('aria-valuenow', String(percent));
      words.textContent = text || '';
    },
    hide() {
      node.hidden = true;
    },
  };
}

/**
 * Say something on the board's one message line. `status.js` turns what is written there into
 * a toast once the board is up — the same door `tools.js`'s `say()` uses, so every passing
 * message on the board looks the same. `tone: 'error'` marks a failure: the line's
 * `data-velm-tone` is set (or cleared) before the words, because `status.js` reads it with them.
 */
export function say(doc, message, tone = '') {
  const line = doc && doc.getElementById ? doc.getElementById('velm-status') : null;
  if (line) {
    if (line.dataset) {
      if (tone) line.dataset.velmTone = tone;
      else delete line.dataset.velmTone;
    }
    line.hidden = false;
    line.textContent = message;
  } else if (tone === 'error') {
    console.error(message);
  } else {
    console.log(message);
  }
}

/** The next turn of the event loop after a frame's worth of time. Not `requestAnimationFrame`:
 *  a hidden tab does not run it, and a dialog waiting on it would wait for ever. */
export function nextFrame(win) {
  return new Promise((resolve) => (win || globalThis).setTimeout(resolve, 20));
}

/** An error as one sentence. */
export function errorText(error) {
  if (!error) return 'Something went wrong.';
  if (typeof error === 'string') return error;
  if (error.message) return String(error.message);
  return String(error);
}

/** An `AbortError`, for a cancelled export. */
export function abortError() {
  const error = new Error('Cancelled.');
  error.name = 'AbortError';
  return error;
}

/** Parse what a `velm_*` export answered as JSON; `null` for anything else. */
export function parseJson(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Call a `velm_*` export that answers `{"ok":…}` until it is not `busy`.
 *
 * `busy` means a frame held the board at that instant; the next turn it will not. A module that
 * throws is a module that will throw for ever (`panic = "abort"`), so that is said as such.
 */
export async function untilFree(win, call, tries = RETRIES) {
  for (let attempt = 0; ; attempt += 1) {
    let raw;
    try {
      raw = call();
    } catch (error) {
      throw new Error(`The board stopped answering: ${errorText(error)}`);
    }
    const answer = parseJson(raw);
    if (!answer) throw new Error('The board answered with something this page cannot read.');
    if (answer.ok === false && answer.error === 'busy') {
      if (attempt >= tries) throw new Error('The board stayed busy; try again in a moment.');
      await nextFrame(win);
      continue;
    }
    return answer;
  }
}

/**
 * The API base — `https://host:port/` — from the viewer's blob base, or `null` when the page has
 * no server behind it (the static development board's `./blobs/`).
 */
export function apiBaseFrom(blobBase, href) {
  if (typeof blobBase !== 'string' || !blobBase) return null;
  let url;
  try {
    url = new URL(blobBase, href);
  } catch {
    return null;
  }
  const tail = 'api/v1/blobs/';
  if (!url.pathname.endsWith(`/${tail}`)) return null;
  url.pathname = url.pathname.slice(0, -tail.length);
  url.search = '';
  url.hash = '';
  return url.href;
}

/**
 * The API base a board module builds its addresses under, ending in `/`, or `null` when the page
 * has no server behind it. `apiBase` is `viewer.js`'s (`docs/embed/protocol.md` §7): the API root
 * with no trailing slash, `''` when the API is the page's own origin — which a static development
 * board also says, so `''` falls back to the blob base, whose `./blobs/` says there is no server.
 */
export function resolveApiBase({ apiBase = null, blobBase = null } = {}, href) {
  if (typeof apiBase === 'string' && apiBase.trim()) {
    try {
      const url = new URL(apiBase.trim(), href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      url.search = '';
      url.hash = '';
      if (!url.pathname.endsWith('/')) url.pathname += '/';
      return url.href;
    } catch {
      return null;
    }
  }
  return apiBaseFrom(blobBase, href);
}

/** ⌘ on Apple devices, Ctrl+ elsewhere: how a shortcut is written in a sentence. */
export function modifier(nav = globalThis.navigator) {
  const platform = nav ? String(nav.platform || nav.userAgent || '') : '';
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? '⌘' : 'Ctrl+';
}

/** A request's headers: the token as a bearer header, and only when there is one. */
export function authHeaders(token, extra = {}) {
  return token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };
}

/** A blob's address, built exactly as the screen builds it (`images.rs`). */
export function blobUrl(blobBase, hash, blobSuffix = '') {
  return `${blobBase}${encodeURIComponent(hash)}${blobSuffix || ''}`;
}

/**
 * Hand a file over to be saved, and answer what can honestly be said of it:
 *
 * - `'saved'`: the host saved it — its `velm:file-saved` said so;
 * - `'cancelled'`: the host asked the person, and they closed its save panel;
 * - `'handed'`: a download link was clicked (or a listener took the file and promised nothing).
 *   A browser tells the page nothing back — not whether the person kept the file, not whether
 *   a web view dropped it (QA-2) — so nothing may be claimed of it.
 *
 * Throws when the host says the save failed: an `Error` whose message is the host's reason
 * (`velm:file-saved` `error`), or empty when it gave none.
 *
 * A `velm:save-file` event goes out first, cancelable, with `{ name, type, blob }`
 * (`docs/embed/protocol.md` §7): a host that saves files its own way (a native save panel) takes
 * it, calls `preventDefault()` and sets `detail.saving` to a promise of `true` (saved) or `false`
 * (cancelled), rejected when the save failed — which is waited for, so "Exported" is never said
 * of a file nobody kept. Otherwise a download link is clicked. ⚠ The blob URL is revoked late,
 * not at once: revoking synchronously races the download the click just started.
 *
 * ⚠ The File System Access picker (`showSaveFilePicker`) would let a Chromium browser confirm a
 * save too, and is deliberately not used: it must open inside the click, before a PNG that can
 * take seconds is drawn, and Chromium creates (or empties) the file it names as it is picked —
 * a cancelled or failed export would leave an empty file where the person chose to save.
 */
export async function saveFile({ win, doc, blob, name }) {
  const detail = { name, type: blob.type, blob };
  const event = new win.CustomEvent('velm:save-file', { cancelable: true, detail });
  if (!win.dispatchEvent(event)) {
    const saving = event.detail && event.detail.saving;
    if (!saving || typeof saving.then !== 'function') return 'handed';
    let saved;
    try {
      saved = await saving;
    } catch (error) {
      throw saveError(error);
    }
    return saved === true ? 'saved' : 'cancelled';
  }
  const url = win.URL.createObjectURL(blob);
  const link = doc.createElement('a');
  link.href = url;
  link.download = name;
  link.style.display = 'none';
  doc.body.append(link);
  link.click();
  link.remove();
  win.setTimeout(() => win.URL.revokeObjectURL(url), 60_000);
  return 'handed';
}

/** A host's failed save as an `Error` whose message is its reason, or empty. */
function saveError(error) {
  if (error instanceof Error) return error;
  const out = new Error(typeof error === 'string' ? error : '');
  out.name = 'SaveError';
  return out;
}

// ─────────────────────────────────────────────────────────────────────── pure parts

/**
 * A file name from a board's title. Characters no file system takes become `-`, control
 * characters and runs of space become one space, and an empty title is "Velm board".
 */
export function fileName(title, extension) {
  let stem = String(title ?? '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  const points = Array.from(stem);
  if (points.length > 100) stem = points.slice(0, 100).join('').trim();
  if (!stem) stem = 'Velm board';
  return `${stem}.${extension}`;
}

/**
 * The size to decode a picture at for one tile: big enough that the slot it fills on the export
 * gets a texel per pixel — covering the slot when it is cropped to it, fitting inside when not —
 * never larger than the file itself, and never past the screen's ceiling.
 */
export function pictureSize(natural, box, cover, ceiling = PICTURE_CEILING) {
  const [iw, ih] = natural;
  if (!(iw > 0 && ih > 0)) return null;
  const [bw, bh] = box;
  let scale = 1;
  if (bw > 0 && bh > 0) scale = cover ? Math.max(bw / iw, bh / ih) : Math.min(bw / iw, bh / ih);
  scale = Math.min(scale, 1, ceiling / Math.max(iw, ih));
  return [Math.max(1, Math.min(iw, Math.ceil(iw * scale))), Math.max(1, Math.min(ih, Math.ceil(ih * scale)))];
}

/** Copy one tile's rows into the band of whole rows it belongs to, at pixel column `x`. */
export function stitch(band, bandWidth, pixels, tileWidth, rows, x) {
  const rowBytes = tileWidth * 4;
  if (!pixels || pixels.length < rowBytes * rows) {
    throw new Error('A part of the picture came back smaller than it was drawn.');
  }
  if (x + tileWidth > bandWidth) throw new Error('A part of the picture does not fit the picture.');
  for (let y = 0; y < rows; y += 1) {
    band.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), (y * bandWidth + x) * 4);
  }
}

const grouped = (n) => Number(n).toLocaleString('en-US');

/** What a PNG plan will make, for the dialog: `{ size, note }`. */
export function describePlan(plan) {
  if (!plan || !plan.ok) return { size: '', note: plan && plan.error ? plan.error : '' };
  const size = `${grouped(plan.width)} × ${grouped(plan.height)} pixels`;
  let note = '';
  if (plan.limited === 'edge') note = 'Smaller than asked: no side of a picture is longer than 8,192 pixels.';
  else if (plan.limited === 'area') note = 'Smaller than asked: a picture is at most 20 megapixels.';
  return { size, note };
}

/** The scope a dialog opens on: what was asked, else the desktop's rule — the selection if any. */
export function defaultScope(selected, asked = null) {
  if (asked === 'board') return 'board';
  if (asked === 'selection') return selected > 0 ? 'selection' : 'board';
  return selected > 0 ? 'selection' : 'board';
}

/** The toast after an export was saved, in the desktop's words ("Exported …", "Backed up to …"). */
export function doneSentence(format, name, missing = 0) {
  const head = format === 'velm' ? `Backed up to ${name}.` : `Exported ${name}.`;
  if (!missing) return head;
  return `${head} ${pictureNote(missing)}.`;
}

const capitalise = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** "1 picture could not be loaded, so a placeholder stands in for it" — no full stop. */
function pictureNote(missing, where = '') {
  const pictures = missing === 1 ? '1 picture' : `${missing} pictures`;
  const stands = missing === 1 ? 'a placeholder stands' : 'placeholders stand';
  return `${pictures} could not be loaded, so ${stands} in for ${missing === 1 ? 'it' : 'them'}${where}`;
}

/**
 * What to say once `saveFile` answered `outcome`, or `''` for nothing: the desktop's words when
 * the host saved it, nothing when the person cancelled, and for a file handed to the browser —
 * which never says whether it was kept — only what the person needs to know about the file
 * itself (pictures that stand in as placeholders), never that it was exported.
 */
export function outcomeSentence(outcome, format, name, missing = 0) {
  if (outcome === 'saved') return doneSentence(format, name, missing);
  if (outcome === 'handed' && missing) return `${capitalise(pictureNote(missing, ` in ${name}`))}.`;
  return '';
}

/** The toast when the host could not save a file: its reason, on one line, when it gave one. */
export function failedSentence(name, error) {
  const raw = error && typeof error === 'object' ? error.message : error;
  let reason = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (Array.from(reason).length > 300) reason = `${Array.from(reason).slice(0, 299).join('').trimEnd()}…`;
  if (!reason) return `Could not save ${name}.`;
  return `Could not save ${name}: ${reason}${/[.!?…]$/.test(reason) ? '' : '.'}`;
}


/** The sentence a PDF of a scope without frames is refused with — the desktop's, as a sentence. */
export const PDF_NEEDS_FRAMES = 'A PDF is one page per frame, and there are no frames here. Add a frame, or export a PNG or an SVG.';

/** How many of the characters a font note names before it says "and N more". */
const NAMED_CHARACTERS = 12;

/** Why characters had no face, as the end of a sentence ("… because …"); `one` for a single one. */
const FONT_REASONS = Object.freeze({
  none: (one) => `no font on this computer has ${one ? 'it' : 'them'}`,
  failed: (one) => `${one ? 'its font' : 'their fonts'} could not be fetched from the Velm server`,
  timeout: (one) => `${one ? 'its font' : 'their fonts'} took too long to arrive`,
  missing: () => 'this Velm server does not hand out fonts',
  refused: () => 'this Velm server refused to hand out fonts',
  stopped: () => 'the board stopped loading fonts',
  'no-loop': () => 'this page cannot load fonts',
});

/**
 * The sentence for characters a file was written without a face for (QA-12), or `''` for none:
 * which, how many and why. A PNG and a PDF drew them as empty boxes; an SVG keeps the characters
 * (whoever opens it draws them) but its lines were broken and fitted around boxes.
 */
export function fontNote(glyphs, format, name = '') {
  const chars = Array.from(String((glyphs && glyphs.boxes) || ''));
  if (chars.length === 0) return '';
  const why = (FONT_REASONS[glyphs.reason] || FONT_REASONS.none)(chars.length === 1);
  const shown = chars.slice(0, NAMED_CHARACTERS).join(' ');
  const more = chars.length > NAMED_CHARACTERS ? ` and ${chars.length - NAMED_CHARACTERS} more` : '';
  const count = chars.length === 1 ? '1 character' : `${chars.length} characters`;
  const where = name ? ` in ${name}` : '';
  if (format === 'svg') {
    return `${count}${where} had no font while the lines were laid out, because ${why}, so lines with them may break or fit differently: ${shown}${more}.`;
  }
  const show = chars.length === 1 ? 'shows as an empty box' : 'show as empty boxes';
  return `${count}${where} ${show}, because ${why}: ${shown}${more}.`;
}

// ─────────────────────────────────────────────────────────────────────── pictures

/** Decode a picture file at `target(natural)` and read its straight RGBA back. */
export async function decodeAt(win, doc, blob, target) {
  if (typeof win.createImageBitmap !== 'function') return null;
  let bitmap;
  try {
    bitmap = await win.createImageBitmap(blob);
  } catch {
    return null;
  }
  try {
    const size = target([bitmap.width, bitmap.height]);
    if (!size) return null;
    const [width, height] = size;
    let canvas;
    if (typeof win.OffscreenCanvas === 'function') canvas = new win.OffscreenCanvas(width, height);
    else {
      canvas = doc.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
    }
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
    const data = context.getImageData(0, 0, width, height).data;
    return {
      width,
      height,
      natural: [bitmap.width, bitmap.height],
      rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  } catch {
    return null;
  } finally {
    if (typeof bitmap.close === 'function') bitmap.close();
  }
}

/** Fetch one blob, or `null`. */
export async function fetchBlob(win, url, signal) {
  try {
    const response = await win.fetch(url, { signal });
    if (!response.ok) return null;
    return await response.blob();
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    return null;
  }
}

/**
 * Pictures for PNG tiles: fetched, decoded at the size a tile asks for, and kept a while so a
 * picture that spans tiles is decoded once. `want` is one entry of `velm_raster_tile_pictures`.
 *
 * A decoded picture is reused for a later tile only if it has at least the texels that tile
 * needs — worked out from the file's own size, which the first decode recorded — so a picture
 * drawn small in one place and large in another is decoded again for the large one.
 */
export function pictureLoader({ win, doc, blobBase, blobSuffix, signal, fetchPicture, decode }) {
  const cache = new Map();
  let held = 0;
  const fetchOne = fetchPicture || ((hash) => fetchBlob(win, blobUrl(blobBase, hash, blobSuffix), signal));
  const decodeOne = decode || ((blob, target) => decodeAt(win, doc, blob, target));
  return async (want) => {
    const box = [want.width, want.height];
    const entry = cache.get(want.hash);
    if (entry) {
      const needed = pictureSize(entry.natural, box, want.cover);
      if (needed && entry.picture.width >= needed[0] && entry.picture.height >= needed[1]) {
        cache.delete(want.hash);
        cache.set(want.hash, entry);
        return entry.picture;
      }
    }
    const blob = await fetchOne(want.hash);
    if (!blob) return null;
    const picture = await decodeOne(blob, (natural) => pictureSize(natural, box, want.cover));
    if (!picture) return null;
    const natural = Array.isArray(picture.natural) ? picture.natural : [picture.width, picture.height];
    const bytes = picture.rgba.length;
    if (entry) {
      cache.delete(want.hash);
      held -= entry.bytes;
    }
    if (bytes <= DECODED_BUDGET) {
      cache.set(want.hash, { natural, picture, bytes });
      held += bytes;
      for (const [key, old] of cache) {
        if (held <= DECODED_BUDGET) break;
        cache.delete(key);
        held -= old.bytes;
      }
    }
    return picture;
  };
}

// ─────────────────────────────────────────────────────────────────────── the pipelines

const call = (mod, name, ...args) => {
  if (typeof mod[name] !== 'function') throw new Error(`This build of the board has no ${name}().`);
  try {
    return mod[name](...args);
  } catch (error) {
    throw new Error(`The board stopped answering: ${errorText(error)}`);
  }
};

/** How long an export waits for the machine's fonts before it writes without them (QA-12). */
export const FONT_WAIT_MS = 30000;

/**
 * Before anything is drawn (QA-12): asks for every face the export's words need, waits for the
 * font loop to have them, and answers what would still be a NO GLYPH box.
 *
 * `velm_export_glyphs` walks the export's whole scope as the writer will — for a PNG every
 * widget measured afresh (table cells, mind-map nodes, kanban cards, chart categories), every
 * card block and every item's words, off screen or not — and asks; `fonts.settle` (`fonts.js`)
 * waits, at most `timeout`; a second look, which asks nothing, names the characters no face
 * here maps. A face whose file changed since velmd listed it is asked for once more.
 *
 * Answers `{ boxes, reason, waited }`: `boxes` the characters, `''` for none; `reason` why
 * (`fontNote`'s keys), `null` with no boxes; `waited` whether it waited for faces. A build with
 * no `velm_export_glyphs` (an older bundle, a test's stand-in) answers `{ boxes: '', reason: null,
 * waited: false, checked: false }`. `deps`: `{ win, fonts, signal, onProgress, timeout }`, where
 * `fonts` is the font loop (`mountFonts`'s answer), `win.velmFonts` when not given.
 */
export async function prepareGlyphs(mod, { scope = 'board', format = 'png' } = {}, deps = {}) {
  const { win = globalThis, signal = null, onProgress = () => {}, timeout = FONT_WAIT_MS } = deps;
  const fonts = deps.fonts || win.velmFonts || null;
  if (!mod || typeof mod.velm_export_glyphs !== 'function') {
    return { boxes: '', reason: null, waited: false, checked: false };
  }
  const look = async (ask) => {
    if (signal && signal.aborted) throw abortError();
    const answer = await untilFree(win, () => call(mod, 'velm_export_glyphs', JSON.stringify({ scope, format, ask })));
    if (!answer.ok) throw new Error(answer.error || 'The export could not look at its words.');
    return answer;
  };
  const asked = await look(true);
  let settled = null;
  if (asked.wanted) {
    if (fonts && typeof fonts.settle === 'function') {
      const started = Date.now();
      const wait = async (limit) => {
        onProgress({ phase: 'fonts', done: 0, total: 0 });
        return fonts.settle({
          timeout: limit,
          signal,
          onProgress: ({ loaded, pending }) => onProgress({ phase: 'fonts', done: loaded, total: loaded + pending }),
        });
      };
      settled = await wait(timeout);
      if (settled.reason === 'failed' && settled.failures.some((failure) => failure.why === 'changed')) {
        const again = await look(true);
        const left = Math.max(0, timeout - (Date.now() - started));
        if (again.asked && left > 0) settled = await wait(left);
      }
    } else {
      settled = { ok: false, reason: 'no-loop' };
    }
  }
  const checked = await look(false);
  const boxes = String(checked.boxes || '');
  let reason = null;
  if (boxes) {
    if (!settled || settled.ok) reason = 'none';
    else if (settled.reason === 'off') reason = settled.off === 'refused' ? 'refused' : 'missing';
    else reason = settled.reason;
  }
  return { boxes, reason, waited: settled !== null, checked: true };
}

/**
 * A PNG: its words' faces waited for (`prepareGlyphs`), then planned, drawn a tile at a time,
 * stitched a band of rows at a time and encoded. Answers `{ blob, plan, missing, glyphs }`.
 * `deps`: `{ win, loadPicture, onProgress, signal, fonts, fontTimeout }`.
 */
export async function exportPng(mod, { scope = 'board', scale = 1, background = 'board' } = {}, deps = {}) {
  const { win = globalThis, loadPicture = async () => null, onProgress = () => {}, signal = null } = deps;
  const glyphs = await prepareGlyphs(mod, { scope, format: 'png' }, {
    win, fonts: deps.fonts, signal, onProgress, timeout: deps.fontTimeout,
  });
  const plan = await untilFree(win, () => call(mod, 'velm_raster_plan', JSON.stringify({ scope, scale, background })));
  if (!plan.ok) throw new Error(plan.error || 'The picture could not be planned.');
  const { width, height, columns, rows } = plan;
  const [tileWidth, tileHeight] = plan.tile;
  const total = plan.tiles;
  const png = new PngWriter(width, height, { alpha: background === 'transparent' });
  const missing = new Set();
  try {
    for (let row = 0; row < rows; row += 1) {
      const bandHeight = Math.min(tileHeight, height - row * tileHeight);
      const band = new Uint8Array(width * bandHeight * 4);
      for (let column = 0; column < columns; column += 1) {
        if (signal && signal.aborted) throw abortError();
        const index = row * columns + column;
        onProgress({ phase: 'drawing', done: index, total });
        const wanted = parseJson(call(mod, 'velm_raster_tile_pictures', index));
        const pictures = [];
        for (const want of Array.isArray(wanted) ? wanted : []) {
          if (!want || typeof want.hash !== 'string') continue;
          const picture = await loadPicture(want);
          if (signal && signal.aborted) throw abortError();
          if (picture) pictures.push({ hash: want.hash, ...picture });
          else missing.add(want.hash);
        }
        // ⚠ The pictures are handed in and the tile drawn **in one task**, with no `await`
        // between: a screen frame in between could evict an upload it did not ask for.
        let drawn = false;
        for (let attempt = 0; attempt <= RETRIES && !drawn; attempt += 1) {
          for (const picture of pictures) {
            if (!call(mod, 'velm_raster_put_picture', picture.hash, picture.width, picture.height, picture.rgba)) {
              missing.add(picture.hash);
            }
          }
          const said = call(mod, 'velm_raster_render', index);
          if (said === '') drawn = true;
          else if (said === 'busy') await nextFrame(win);
          else throw new Error(said);
        }
        if (!drawn) throw new Error('The board stayed busy, so the picture could not be drawn.');
        let pixels;
        try {
          pixels = await mod.velm_raster_read();
        } catch (error) {
          throw new Error(errorText(error));
        }
        stitch(band, width, pixels, Math.min(tileWidth, width - column * tileWidth), bandHeight, column * tileWidth);
      }
      await png.addRows(band);
    }
    onProgress({ phase: 'encoding', done: total, total });
    const blob = await png.finish();
    return { blob, plan, missing: missing.size, glyphs };
  } catch (error) {
    png.abort();
    throw error;
  } finally {
    try {
      mod.velm_raster_end();
    } catch {
      /* a poisoned module has nothing left to release */
    }
  }
}

/**
 * An SVG or a PDF: the pictures in scope fetched and handed in, its words' faces waited for
 * (`prepareGlyphs`), then the file written. Answers `{ blob, info, missing, glyphs }`.
 * `deps`: `{ win, getBlob, decodePixels, onProgress, signal, fonts: loop, fontTimeout }` — the
 * `fonts` option is the PDF's embedded Inter; `deps.fonts` the font loop.
 */
export async function exportVector(mod, { format, scope = 'board', background = 'none', fonts = false } = {}, deps = {}) {
  const { win = globalThis, getBlob = async () => null, decodePixels = async () => null, onProgress = () => {}, signal = null } = deps;
  const info = await untilFree(win, () => call(mod, 'velm_export_info', scope));
  if (!info.ok) throw new Error(info.error || 'The export could not start.');
  if (format === 'pdf' && !(info.frames > 0)) throw new Error(PDF_NEEDS_FRAMES);
  const glyphs = await prepareGlyphs(mod, { scope, format }, {
    win, fonts: deps.fonts, signal, onProgress, timeout: deps.fontTimeout,
  });
  const hashes = Array.isArray(info.pictures) ? info.pictures.filter((hash) => typeof hash === 'string') : [];
  let missing = 0;
  let done = 0;
  try {
    const queue = hashes.slice();
    const worker = async () => {
      while (queue.length) {
        const hash = queue.shift();
        if (signal && signal.aborted) throw abortError();
        const blob = await getBlob(hash);
        let kept = false;
        if (blob) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const media = call(mod, 'velm_export_put_image', hash, bytes);
          // A PDF carries JPEG and PNG files; anything else is drawn into pixels here. The
          // desktop leaves those pictures out; a placeholder is the last resort, not the rule.
          const fits = format !== 'pdf' || media === 'image/jpeg' || media === 'image/png';
          if (media && fits) kept = true;
          else {
            const pixels = await decodePixels(blob);
            if (pixels) kept = call(mod, 'velm_export_put_pixels', hash, pixels.width, pixels.height, pixels.rgba);
          }
        }
        if (!kept) missing += 1;
        done += 1;
        onProgress({ phase: 'pictures', done, total: hashes.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, hashes.length) }, worker));
    onProgress({ phase: 'writing', done: hashes.length, total: hashes.length });
    const options = JSON.stringify({ format, scope, background, fonts: Boolean(fonts) });
    const bytes = await writeFile(mod, win, options);
    return { blob: new Blob([bytes], { type: formatOf(format).media }), info, missing, glyphs };
  } finally {
    try {
      mod.velm_export_clear();
    } catch {
      /* nothing left to clear */
    }
  }
}

/** `velm_export_file`, waiting out a busy board. */
async function writeFile(mod, win, options) {
  for (let attempt = 0; ; attempt += 1) {
    const bytes = call(mod, 'velm_export_file', options);
    if (bytes && bytes.length) return bytes;
    const why = String(call(mod, 'velm_export_error') || '');
    if (why === 'busy' && attempt < RETRIES) {
      await nextFrame(win);
      continue;
    }
    throw new Error(why && why !== 'busy' ? why : 'The export produced nothing.');
  }
}

/** A CSV or a `.velm` backup. Answers `{ blob }`. */
export async function exportData(mod, { format, scope = 'board' } = {}, { win = globalThis } = {}) {
  const bytes = await writeFile(mod, win, JSON.stringify({ format, scope }));
  return { blob: new Blob([bytes], { type: formatOf(format).media }) };
}

// ─────────────────────────────────────────────────────────────────────── the dialog

function remembered(win) {
  try {
    const raw = win.localStorage.getItem(REMEMBER_KEY);
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function remember(win, value) {
  try {
    win.localStorage.setItem(REMEMBER_KEY, JSON.stringify(value));
  } catch {
    /* storage may be off; the choice just is not kept */
  }
}

async function openExportDialog(mod, ctx, request = {}) {
  const { doc, win } = ctx;
  let info = await untilFree(win, () => call(mod, 'velm_export_info', 'board'));
  if (!info.ok) {
    say(doc, info.error || 'The export could not start.');
    return;
  }
  const selected = Number(info.selected) || 0;
  const kept = remembered(win);
  const state = {
    format: FORMATS.some((f) => f.id === request.format) ? request.format
      : FORMATS.some((f) => f.id === kept.format) ? kept.format : 'png',
    scope: defaultScope(selected, request.scope || null),
    scale: PNG_SCALES.includes(kept.scale) ? kept.scale : 1,
    pngGround: ['board', 'white', 'transparent'].includes(kept.pngGround) ? kept.pngGround : 'board',
    vectorGround: ['none', 'white', 'board'].includes(kept.vectorGround) ? kept.vectorGround : 'none',
    fonts: null,
    running: null,
  };
  const title = typeof info.title === 'string' && info.title.trim() ? info.title.trim() : 'Untitled board';

  const dialog = openDialog(doc, {
    title: 'Export',
    detail: title,
    onSubmit: () => void run(),
    canClose: () => {
      if (state.running) state.running.abort();
      return true;
    },
    onClose: () => {
      ctx.dialog = null;
    },
  });
  ctx.dialog = dialog;
  const { body } = dialog;

  // What: the format, with the desktop's names.
  const formats = makeSection(doc, 'Format');
  const list = el(doc, 'div', 'velm-io-choices');
  list.setAttribute('role', 'radiogroup');
  list.setAttribute('aria-label', 'Format');
  const formatName = uniqueName('velm-io-format');
  const formatInputs = new Map();
  for (const format of FORMATS) {
    const row = el(doc, 'label', 'velm-io-choice');
    const input = doc.createElement('input');
    input.type = 'radio';
    input.name = formatName;
    input.value = format.id;
    input.checked = format.id === state.format;
    input.addEventListener('change', () => {
      if (!input.checked) return;
      state.format = format.id;
      refresh();
    });
    const hint = el(doc, 'span', 'velm-io-choice-hint', format.hint);
    row.append(input, el(doc, 'span', 'velm-io-choice-name', format.name), hint);
    list.append(row);
    formatInputs.set(format.id, { row, input, hint });
  }
  formats.body.append(list);

  // Which part of the board.
  const scopes = makeSegmented(doc, {
    label: 'Export',
    value: state.scope,
    options: [
      { value: 'board', label: 'Whole board' },
      { value: 'selection', label: selected > 0 ? `Selection (${grouped(selected)})` : 'Selection',
        title: selected > 0 ? '' : 'Select something on the board first' },
    ],
    onChange: (value) => {
      state.scope = value;
      void rescope();
    },
  });
  scopes.enable('selection', selected > 0, selected > 0 ? '' : 'Select something on the board first');
  const scopeRow = makeRow(doc, 'Export', scopes.node);

  // A picture's size and ground.
  const sizes = makeSegmented(doc, {
    label: 'Size',
    value: state.scale,
    options: PNG_SCALES.map((scale) => ({ value: scale, label: `${scale}×` })),
    onChange: (value) => {
      state.scale = value;
      refresh();
    },
  });
  const sizeRow = makeRow(doc, 'Size', sizes.node);
  const pngGrounds = makeSegmented(doc, {
    label: 'Background',
    value: state.pngGround,
    options: [
      { value: 'board', label: 'Board' },
      { value: 'white', label: 'White' },
      { value: 'transparent', label: 'Transparent' },
    ],
    onChange: (value) => {
      state.pngGround = value;
      refresh();
    },
  });
  const pngGroundRow = makeRow(doc, 'Background', pngGrounds.node);
  const planLine = el(doc, 'p', 'velm-io-meta');
  planLine.setAttribute('aria-live', 'polite');

  // A drawing's ground, and the font.
  const vectorGrounds = makeSegmented(doc, {
    label: 'Background',
    value: state.vectorGround,
    options: [
      { value: 'none', label: 'None' },
      { value: 'white', label: 'White' },
      { value: 'board', label: 'Board colour' },
    ],
    onChange: (value) => {
      state.vectorGround = value;
    },
  });
  const vectorGroundRow = makeRow(doc, 'Background', vectorGrounds.node);
  const fontRow = el(doc, 'label', 'velm-io-check');
  const fontBox = doc.createElement('input');
  fontBox.type = 'checkbox';
  fontBox.addEventListener('change', () => {
    state.fonts = fontBox.checked;
  });
  const fontWords = el(doc, 'span');
  fontRow.append(fontBox, fontWords);

  const options = makeSection(doc, 'Options');
  options.body.append(scopeRow, sizeRow, pngGroundRow, planLine, vectorGroundRow, fontRow);

  const progress = makeProgress(doc);
  body.append(formats.node, options.node, progress.node);

  const cancel = makeButton(doc, 'Cancel', { onClick: () => dialog.close() });
  const go = makeButton(doc, 'Export', { kind: 'primary', type: 'submit' });
  dialog.actions.append(cancel, go);

  const showOnly = (node, on) => {
    node.hidden = !on;
  };

  function refresh() {
    const format = state.format;
    const frames = Number(info.frames) || 0;
    const pdf = formatInputs.get('pdf');
    const pdfOk = frames > 0;
    pdf.row.toggleAttribute('data-disabled', !pdfOk);
    pdf.hint.textContent = pdfOk
      ? `One page per frame — ${frames === 1 ? '1 page' : `${grouped(frames)} pages`}.`
      : 'One page per frame, and there are no frames here.';
    showOnly(scopeRow, format !== 'velm');
    showOnly(sizeRow, format === 'png');
    showOnly(pngGroundRow, format === 'png');
    showOnly(planLine, format === 'png');
    showOnly(vectorGroundRow, format === 'svg' || format === 'pdf');
    showOnly(fontRow, format === 'pdf');
    const wide = info.wide_text === true;
    if (state.fonts === null) fontBox.checked = wide;
    fontWords.textContent = wide
      ? 'Embed the font — this board has letters a plain PDF would print as “?”.'
      : 'Embed the font';
    options.node.hidden = format === 'velm';
    go.disabled = Boolean(state.running) || (format === 'pdf' && !pdfOk);
    dialog.setError('');
    if (format === 'png') describe();
  }

  function describe() {
    let plan = null;
    try {
      plan = parseJson(call(mod, 'velm_raster_plan', JSON.stringify({
        scope: state.scope, scale: state.scale, background: state.pngGround,
      })));
      mod.velm_raster_end();
    } catch (error) {
      planLine.textContent = errorText(error);
      return;
    }
    if (plan && plan.ok === false && plan.error === 'busy') {
      win.setTimeout(() => {
        if (!state.running && dialog.node.isConnected) describe();
      }, 30);
      return;
    }
    const { size, note } = describePlan(plan);
    planLine.textContent = note ? `${size}. ${note}` : size;
  }

  async function rescope() {
    try {
      const next = await untilFree(win, () => call(mod, 'velm_export_info', state.scope));
      if (next.ok) info = next;
      else dialog.setError(next.error || '');
    } catch (error) {
      dialog.setError(errorText(error));
    }
    refresh();
  }

  const lock = (on) => {
    for (const control of dialog.form.querySelectorAll('input')) control.disabled = on;
    if (!on) {
      scopes.enable('selection', selected > 0, selected > 0 ? '' : 'Select something on the board first');
    }
    go.disabled = on;
  };

  async function run() {
    if (state.running) return;
    const format = state.format;
    if (format === 'pdf' && !(Number(info.frames) > 0)) {
      dialog.setError(PDF_NEEDS_FRAMES);
      return;
    }
    remember(win, { format, scale: state.scale, pngGround: state.pngGround, vectorGround: state.vectorGround });
    const controller = new AbortController();
    state.running = controller;
    lock(true);
    dialog.setError('');
    progress.set(0, 'Starting…');
    const name = fileName(title, formatOf(format).extension);
    const onProgress = ({ phase, done, total }) => {
      if (phase === 'drawing') {
        progress.set(total ? done / total : 0, total > 1 ? `Drawing part ${done + 1} of ${total}…` : 'Drawing…');
      } else if (phase === 'encoding') {
        progress.set(1, 'Writing the PNG…');
      } else if (phase === 'pictures') {
        progress.set(total ? (done / total) * 0.8 : 0.8, `Fetching pictures: ${done} of ${total}`);
      } else if (phase === 'writing') {
        progress.set(0.9, format === 'pdf' ? 'Writing the PDF…' : 'Writing the SVG…');
      } else if (phase === 'fonts') {
        progress.set(total ? done / total : 0, total ? `Fetching fonts: ${done} of ${total}` : 'Fetching fonts…');
      }
    };
    try {
      let result;
      if (format === 'png') {
        const loadPicture = pictureLoader({
          win, doc, blobBase: ctx.blobBase, blobSuffix: ctx.blobSuffix, signal: controller.signal,
        });
        result = await exportPng(mod, { scope: state.scope, scale: state.scale, background: state.pngGround },
          { win, loadPicture, onProgress, signal: controller.signal, fonts: ctx.fonts });
      } else if (format === 'svg' || format === 'pdf') {
        const fonts = state.fonts === null ? info.wide_text === true : state.fonts;
        result = await exportVector(mod, { format, scope: state.scope, background: state.vectorGround, fonts }, {
          win,
          onProgress,
          signal: controller.signal,
          fonts: ctx.fonts,
          getBlob: (hash) => (ctx.blobBase
            ? fetchBlob(win, blobUrl(ctx.blobBase, hash, ctx.blobSuffix), controller.signal) : Promise.resolve(null)),
          decodePixels: (blob) => decodeAt(win, doc, blob,
            (natural) => pictureSize(natural, [0, 0], false, PDF_PIXEL_CEILING)),
        });
      } else {
        progress.set(0.5, 'Writing…');
        result = await exportData(mod, { format, scope: state.scope }, { win });
      }
      if (controller.signal.aborted) throw abortError();
      state.running = null;
      dialog.close(true);
      // After the dialog has gone: a host's save panel is the next thing on screen, and the
      // sentence waits for its answer.
      const missing = result.missing || 0;
      // Characters written without a face (QA-12): said whenever the file reached the person,
      // in the error tone — a file with boxes in it is not a file that came out right.
      const glyphNote = fontNote(result.glyphs, format, name);
      void saveFile({ win, doc, blob: result.blob, name }).then(
        (outcome) => {
          const words = outcomeSentence(outcome, format, name, missing);
          if (glyphNote && (outcome === 'saved' || outcome === 'handed')) {
            say(doc, words ? `${words} ${glyphNote}` : glyphNote, 'error');
          } else if (words) say(doc, words);
        },
        (error) => say(doc, failedSentence(name, error), 'error'),
      );
    } catch (error) {
      state.running = null;
      progress.hide();
      lock(false);
      refresh();
      if (error && error.name === 'AbortError') {
        if (dialog.node.isConnected) dialog.setError('Export cancelled.');
        return;
      }
      dialog.setError(errorText(error));
    }
  }

  refresh();
  go.focus();
}

/**
 * Mount export on a board page: the Board menu's *Export…* row, and `window.velmExport.open()`
 * for any other surface (the canvas's right-click menu asks with `{ scope: 'selection' }`).
 *
 * `mountArgs` is the viewer's: `{ canvas, boardId, token, blobBase, blobSuffix, fonts }`, `fonts`
 * the font loop (`mountFonts`'s answer). Answers `{ open, unmount }`, or `null` when this build of
 * the board cannot export.
 */
export function mountExport(mod, { canvas, blobBase = null, blobSuffix = '', document: docOption, fonts = null } = {}) {
  const doc = docOption || (canvas && canvas.ownerDocument) || globalThis.document;
  if (!mod || !doc) return null;
  const win = doc.defaultView || globalThis;
  if (typeof mod.velm_export_info !== 'function' || typeof mod.velm_export_file !== 'function') {
    console.warn('velm export: this build has no velm_export_info(); export stays off.');
    return null;
  }
  ensureIoStyle(doc);
  // `fonts`: the font loop (`fonts.js`), which an export waits on for its words' faces (QA-12).
  // Without it, `prepareGlyphs` looks for `window.velmFonts` at the export, and without either
  // an export that needed a face says so.
  const ctx = { doc, win, blobBase, blobSuffix, dialog: null, fonts };
  const open = (request = {}) => {
    if (ctx.dialog) return;
    openExportDialog(mod, ctx, request || {}).catch((error) => say(doc, errorText(error), 'error'));
  };
  let removeRow = () => {};
  let live = true;
  import('./chrome.js')
    .then((chrome) => {
      if (!live || typeof chrome.addBoardAction !== 'function') return;
      // A group of its own, as the desktop's Board menu has its Export submenu (`command.rs`
      // `Menu::Board`: a rule above Export and another above History…).
      removeRow = chrome.addBoardAction({ id: 'export', label: 'Export…', run: () => open(), order: 40, separator: true });
    })
    .catch(() => {
      /* no Board menu in this page: the window door still works */
    });
  const door = { open };
  win.velmExport = door;
  return {
    open,
    unmount() {
      live = false;
      removeRow();
      if (ctx.dialog) ctx.dialog.close(true);
      if (win.velmExport === door) delete win.velmExport;
    },
  };
}
