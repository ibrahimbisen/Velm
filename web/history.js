// History: a board's restore points — list, preview, restore, and "Save this version".
//
// The desktop keeps restore points inside each board's own database, automatic ones on its
// autosave schedule and labelled ones that are never pruned; its History command could only
// count them ("a browser for them is not built yet", `vellum-app` `actions.rs`). `velmd` keeps the
// same points for a board edited in a tab (`crates/velmd/src/history.rs`) and this is the browser
// for them:
//
//   GET  /api/v1/boards/{id}/history          the points, newest first
//   GET  /api/v1/boards/{id}/history/{point}  one point's snapshot
//   POST /api/v1/boards/{id}/history          {"label"} → a labelled point of the board as saved
//
// **A restore is a set of new edits, not a rewrite** (`crates/vellum-web/src/download/points.rs`,
// `vellum_io::restore`): the tab reverts its own copy of the document to the point's version,
// which writes forward operations — one undo step — and sends them through `/sync` like any other
// edit, so every peer converges on it and nothing in the history is lost. Before it does, it makes
// sure every edit has reached the server and asks the server to keep a labelled point of the board
// as it is now, so a restore can always be taken back two ways: ⌘Z here, and that point.
//
// Rules this file keeps with the rest of `web/`: titles and labels are other people's words and
// only reach the DOM through `textContent`; the preview is an SVG shown through an `<img>`, which
// runs no script and loads nothing; colours are `var(--velm-*)`; in a host the token is `null` and
// `embed.js` authorises the requests, so no `?token=` is ever put in a URL here.

import {
  authHeaders,
  blobUrl,
  decodeAt,
  el,
  ensureIoStyle,
  errorText,
  fetchBlob,
  makeButton,
  makeProgress,
  modifier,
  nextFrame,
  openDialog,
  parseJson,
  pictureSize,
  resolveApiBase,
  say,
  untilFree,
} from './export.js';
import { encodePng } from './png.js';

const STYLE_ID = 'velm-history-style';

/** The server's own bound on a label (`history.rs` `MAX_LABEL`). */
export const MAX_LABEL = 120;

/** How long a restore waits for this tab's edits to reach the server before refusing. */
const FLUSH_LIMIT_MS = 6000;

/** A preview picture larger than this many bytes is shrunk before it goes into the SVG. */
const PREVIEW_PICTURE_BYTES = 256 * 1024;
/** …to at most this many pixels a side. */
const PREVIEW_PICTURE_EDGE = 512;

const CSS = `
/* The History dialog (history.js). Tokens only; the classes are structural and VH may restyle
   them freely. Built on export.js's velm-io-* kit. */
.velm-history { display: grid; grid-template-columns: minmax(220px, 300px) 1fr; gap: var(--velm-space-4); min-height: 360px; }
@media (max-width: 680px) { .velm-history { grid-template-columns: 1fr; } }
.velm-history-side { display: flex; flex-direction: column; gap: var(--velm-space-2); min-width: 0; }
.velm-history-list {
  display: flex; flex-direction: column; gap: 2px; min-height: 120px; max-height: min(52vh, 520px);
  overflow-y: auto; margin: 0 calc(-1 * var(--velm-space-1)); padding: 0 var(--velm-space-1);
}
.velm-history-day {
  margin: var(--velm-space-2) 0 2px; padding: 0 var(--velm-space-2);
  color: var(--velm-text-muted); font-size: var(--velm-size-caption);
  font-weight: var(--velm-weight-semibold); letter-spacing: var(--velm-tracking-caps); text-transform: uppercase;
}
.velm-history-day:first-child { margin-top: 0; }
.velm-history-point {
  display: grid; grid-template-columns: auto 1fr; column-gap: var(--velm-space-3); align-items: baseline;
  width: 100%; box-sizing: border-box; padding: var(--velm-space-2);
  border: 0; border-radius: var(--velm-radius-sm); background: none; color: var(--velm-text);
  font: inherit; text-align: left; cursor: default;
}
@media (hover: hover) { .velm-history-point:hover { background: var(--velm-hover); } }
.velm-history-point[aria-current="true"] { background: var(--velm-selected); }
.velm-history-point:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-history-time { font-variant-numeric: tabular-nums; color: var(--velm-text-secondary); }
.velm-history-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.velm-history-point[data-automatic] .velm-history-label { color: var(--velm-text-secondary); }
.velm-history-sub { grid-column: 2; color: var(--velm-text-muted); font-size: var(--velm-size-meta);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.velm-history-empty { margin: 0; padding: var(--velm-space-3) var(--velm-space-2); color: var(--velm-text-muted); }
.velm-history-save { display: flex; gap: var(--velm-space-2); }
.velm-history-save[hidden] { display: none; }
.velm-history-save .velm-io-field { flex: 1 1 auto; min-width: 0; }
.velm-history-main { display: flex; flex-direction: column; gap: var(--velm-space-3); min-width: 0; }
.velm-history-frame {
  position: relative; flex: 1 1 auto; min-height: 240px; max-height: min(52vh, 520px);
  display: flex; align-items: center; justify-content: center; overflow: hidden;
  border-radius: var(--velm-radius-md); background: var(--velm-board);
  box-shadow: inset 0 0 0 1px var(--velm-border);
}
.velm-history-frame img { display: block; max-width: 100%; max-height: 100%; object-fit: contain; }
.velm-history-frame img[hidden] { display: none; }
.velm-history-placeholder { margin: 0; padding: var(--velm-space-4); color: var(--velm-text-muted); text-align: center; }
.velm-history-what { margin: 0; font-weight: var(--velm-weight-medium); overflow-wrap: anywhere; }
.velm-history-changes { margin: 0; color: var(--velm-text-secondary); overflow-wrap: anywhere; }
.velm-history-confirm {
  display: flex; flex-direction: column; gap: var(--velm-space-2);
  padding: var(--velm-space-3); border-radius: var(--velm-radius-md); background: var(--velm-accent-soft);
}
.velm-history-confirm[hidden] { display: none; }
.velm-history-confirm p { margin: 0; }
`;

function ensureStyle(doc) {
  ensureIoStyle(doc);
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

// ─────────────────────────────────────────────────────────────────────── pure parts

/** The server's list, validated; `null` for something that is not one. Newest first, as sent. */
export function parsePoints(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.points)) return null;
  const points = [];
  for (const point of raw.points) {
    if (!point || typeof point !== 'object') continue;
    const id = Number(point.id);
    const created = Number(point.created);
    if (!Number.isSafeInteger(id) || !Number.isFinite(created)) continue;
    points.push({
      id,
      created,
      label: typeof point.label === 'string' && point.label.trim() ? point.label.trim() : null,
      automatic: point.automatic === true,
      title: typeof point.title === 'string' ? point.title : '',
      items: Number.isFinite(Number(point.items)) ? Math.max(0, Math.floor(Number(point.items))) : 0,
      bytes: Number.isFinite(Number(point.bytes)) ? Math.max(0, Math.floor(Number(point.bytes))) : 0,
    });
  }
  return points;
}

/** A label the server will take (`history.rs` `label_in`), or a sentence saying why not. */
export function checkLabel(label) {
  const text = String(label ?? '').trim();
  if (!text) return { ok: false, error: 'Give this version a name.' };
  if (Array.from(text).length > MAX_LABEL) return { ok: false, error: `A name is at most ${MAX_LABEL} characters.` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return { ok: false, error: 'A name cannot contain control characters.' };
  return { ok: true, label: text };
}

const startOfDay = (ms, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(ms));
  return parts; // YYYY-MM-DD in that zone: comparable as a string
};

/** "Today", "Yesterday", or the date — the heading over a day's points. */
export function dayLabel(ms, now = Date.now(), { locale, timeZone } = {}) {
  const day = startOfDay(ms, timeZone);
  if (day === startOfDay(now, timeZone)) return 'Today';
  if (day === startOfDay(now - 86_400_000, timeZone)) return 'Yesterday';
  const sameYear = day.slice(0, 4) === startOfDay(now, timeZone).slice(0, 4);
  return new Intl.DateTimeFormat(locale, {
    timeZone, weekday: 'long', day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }),
  }).format(new Date(ms));
}

/**
 * The reader's clock: `{ hourCycle: 'h12' }` or `{ hourCycle: 'h23' }` when the host has said
 * which (`<html data-velm-clock="12|24">`, from `velm:init`'s `clock`), else `{}` — the language's
 * own convention ("4:31 PM" in en-US, "16:31" in en-GB). A web page cannot read the system's
 * 12/24-hour switch itself: Chrome formats by the language, so only the host can say.
 */
export function clockFrom(doc = globalThis.document) {
  const root = doc && doc.documentElement;
  const said = root && root.dataset ? root.dataset.velmClock : null;
  if (said === '12') return { hourCycle: 'h12' };
  if (said === '24') return { hourCycle: 'h23' };
  return {};
}

const cycle = (hourCycle) => (hourCycle === 'h12' || hourCycle === 'h23' ? { hourCycle } : {});

/**
 * "4:31 PM" or "16:31": the hour as a number, never padded — `hour: '2-digit'` printed "04:31 PM"
 * on a 12-hour clock — in the reader's clock (`clockFrom`).
 */
export function timeLabel(ms, { locale, timeZone, hourCycle } = {}) {
  return new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit', ...cycle(hourCycle) })
    .format(new Date(ms));
}

/** "9 Dec 2026, 16:31" or "Dec 9, 2026, 4:31 PM" — for a sentence or a label. */
export function whenLabel(ms, { locale, timeZone, hourCycle } = {}) {
  return new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'short', ...cycle(hourCycle) })
    .format(new Date(ms));
}

/** The points grouped under day headings, newest day first, each day newest first. */
export function groupByDay(points, now = Date.now(), options = {}) {
  const groups = [];
  for (const point of points) {
    const day = dayLabel(point.created, now, options);
    const last = groups.at(-1);
    if (last && last.day === day) last.points.push(point);
    else groups.push({ day, points: [point] });
  }
  return groups;
}

/** What a point is called in the list. */
export function pointName(point) {
  if (point.label) return point.label;
  return point.automatic ? 'Automatic save' : 'Saved version';
}

const count = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** One line under a point: its size, and its old name when the board was called something else. */
export function pointDetail(point, currentTitle = '') {
  const parts = [count(point.items, 'item', 'items')];
  if (point.title && currentTitle && point.title !== currentTitle) parts.push(`called “${point.title}”`);
  return parts.join(' · ');
}

/** What a restore would do, from `velm_point_open`'s `changes`, in one sentence. */
export function changesSentence(changes, title = '') {
  if (!changes) return '';
  const back = Number(changes.brought_back) || 0;
  const gone = Number(changes.removed) || 0;
  const changed = Number(changes.changed) || 0;
  const parts = [];
  if (back) parts.push(`brings back ${count(back, 'item', 'items')}`);
  if (gone) parts.push(`removes ${count(gone, 'item', 'items')} added since`);
  if (changed) parts.push(`puts ${count(changed, 'item', 'items')} back the way ${changed === 1 ? 'it was' : 'they were'}`);
  const renamed = changes.retitled === true && title ? ` and names the board “${title}” again` : '';
  if (!parts.length) {
    return renamed ? `Restoring changes no item${renamed}.` : 'This is the board as it is now.';
  }
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  return `Restoring ${list}${renamed}.`;
}

/** The label of the point taken just before a restore. Always a valid label. */
export function beforeRestoreLabel(point, options = {}) {
  const label = `Before restoring the version from ${whenLabel(point.created, options)}`;
  return Array.from(label).slice(0, MAX_LABEL).join('');
}

/** A status the history routes answered instead of what was asked, as a sentence. */
export function historyFailure(status, what = 'versions') {
  if (status === 401 || status === 403) return 'This server did not accept the sign-in.';
  if (status === 404) return `The server has no ${what} for this board.`;
  if (status === 405 || status === 501) return 'This server cannot keep versions of boards yet.';
  if (status === 400) return 'The server refused that request.';
  return `The server did not answer (HTTP ${status}).`;
}

/**
 * Wait until every edit in this tab has reached the server. Answers `true` when it has (or the
 * board has nothing to send), `false` when `limit` passed first. ⚠ `push_state`, not
 * `push_unsaved`: the latter cannot tell "clean" from "a frame holds the board".
 */
export async function flushEdits(mod, { win = globalThis, limit = FLUSH_LIMIT_MS, now = () => Date.now() } = {}) {
  if (typeof mod.push_state !== 'function') return true;
  if (typeof mod.push_now === 'function') mod.push_now();
  const began = now();
  for (;;) {
    const state = String(mod.push_state());
    if (state === 'clean' || state === 'off') return true;
    if (now() - began > limit) return false;
    if (state === 'unsaved' && typeof mod.push_now === 'function') mod.push_now();
    await new Promise((resolve) => win.setTimeout(resolve, 100));
  }
}

// ─────────────────────────────────────────────────────────────────────── the server

function routes(api, boardId) {
  const base = new URL(`api/v1/boards/${encodeURIComponent(boardId)}/history`, api).href;
  return { list: base, point: (id) => `${base}/${encodeURIComponent(String(id))}` };
}

async function request(win, url, token, init = {}) {
  let response;
  try {
    response = await win.fetch(url, { cache: 'no-store', ...init, headers: authHeaders(token, init.headers || {}) });
  } catch {
    throw new Error('The server could not be reached.');
  }
  return response;
}

/** Why a request failed, in the server's own words when it gave some. */
async function refusal(response, what) {
  let words = '';
  try {
    words = (await response.text()).trim();
  } catch {
    /* no body */
  }
  if (response.status === 400 && words && words.length < 200) {
    return words.charAt(0).toUpperCase() + words.slice(1) + (words.endsWith('.') ? '' : '.');
  }
  return historyFailure(response.status, what);
}

/** The board's points. */
export async function listPoints(win, api, boardId, token) {
  const response = await request(win, routes(api, boardId).list, token);
  if (!response.ok) throw new Error(await refusal(response, 'versions'));
  const points = parsePoints(await response.json().catch(() => null));
  if (!points) throw new Error('The server answered with something this page cannot read.');
  return points;
}

/** One point's snapshot bytes. */
export async function readPoint(win, api, boardId, token, id) {
  const response = await request(win, routes(api, boardId).point(id), token);
  if (!response.ok) throw new Error(await refusal(response, 'copy of that version'));
  return new Uint8Array(await response.arrayBuffer());
}

/** Keep a labelled point of the board as the server has it. Answers `{ id, label }`. */
export async function savePoint(win, api, boardId, token, label) {
  const checked = checkLabel(label);
  if (!checked.ok) throw new Error(checked.error);
  const response = await request(win, routes(api, boardId).list, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: checked.label }),
  });
  if (!response.ok) throw new Error(await refusal(response, 'versions'));
  const answer = await response.json().catch(() => null);
  if (!answer || !Number.isSafeInteger(Number(answer.id))) {
    throw new Error('The server answered with something this page cannot read.');
  }
  return { id: Number(answer.id), label: typeof answer.label === 'string' ? answer.label : checked.label };
}

/**
 * Restore the open point: edits sent, a point of now kept, then the board reverted.
 * `steps` are injected for the test; answers what `velm_point_restore` said.
 */
export async function restoreOpened(mod, point, { win = globalThis, keepNow, flush = flushEdits, labelOptions } = {}) {
  if (!(await flush(mod, { win }))) {
    throw new Error('Your latest changes have not reached the server yet, so nothing was restored. Check the connection and try again.');
  }
  await keepNow(beforeRestoreLabel(point, labelOptions));
  const answer = await untilFree(win, () => mod.velm_point_restore());
  if (!answer.ok) throw new Error(answer.error || 'The board could not be restored.');
  if (answer.changed && typeof mod.push_now === 'function') mod.push_now();
  return answer;
}

// ─────────────────────────────────────────────────────────────────────── the dialog

async function previewPictures(mod, ctx, hashes, signal) {
  const { win, doc } = ctx;
  let added = 0;
  const queue = hashes.slice();
  const work = async () => {
    while (queue.length) {
      if (signal.aborted) return;
      const hash = queue.shift();
      const blob = await fetchBlob(win, blobUrl(ctx.blobBase, hash, ctx.blobSuffix), signal).catch(() => null);
      if (!blob) continue;
      let bytes;
      if (blob.size <= PREVIEW_PICTURE_BYTES) {
        bytes = new Uint8Array(await blob.arrayBuffer());
      } else {
        const small = await decodeAt(win, doc, blob,
          (natural) => pictureSize(natural, [PREVIEW_PICTURE_EDGE, PREVIEW_PICTURE_EDGE], false, PREVIEW_PICTURE_EDGE));
        if (!small) continue;
        bytes = new Uint8Array(await (await encodePng(small.width, small.height, small.rgba)).arrayBuffer());
      }
      if (signal.aborted) return;
      try {
        if (mod.velm_point_put_image(hash, bytes)) added += 1;
      } catch {
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, hashes.length) }, work));
  return added;
}

function openHistory(mod, ctx) {
  const { doc, win } = ctx;
  ensureStyle(doc);
  // The reader's clock, read once per opening: every time in the dialog says it the same way.
  const clock = clockFrom(doc);
  const undoKey = `${modifier(win.navigator)}Z`;
  const state = {
    points: [],
    current: null,
    opened: null,
    loading: null,
    busy: false,
    previewUrl: null,
    title: '',
  };

  const dialog = openDialog(doc, {
    title: 'History',
    detail: 'Velm keeps a version every five minutes while this board changes. Versions you save with a name are kept for good.',
    wide: true,
    canClose: () => !state.busy,
    onClose: () => {
      if (state.loading) state.loading.abort();
      if (state.previewUrl) win.URL.revokeObjectURL(state.previewUrl);
      try {
        mod.velm_point_close();
      } catch {
        /* nothing open */
      }
      ctx.dialog = null;
    },
  });
  ctx.dialog = dialog;

  const layout = el(doc, 'div', 'velm-history');
  const side = el(doc, 'div', 'velm-history-side');
  const saveOpen = makeButton(doc, 'Save this version…');
  const saveForm = el(doc, 'div', 'velm-history-save');
  saveForm.hidden = true;
  const saveField = el(doc, 'input', 'velm-io-field');
  saveField.type = 'text';
  saveField.maxLength = MAX_LABEL * 2;
  saveField.placeholder = 'Name this version';
  saveField.setAttribute('aria-label', 'Name this version');
  saveField.autocomplete = 'off';
  saveField.spellcheck = false;
  const saveGo = makeButton(doc, 'Save', { kind: 'primary' });
  saveForm.append(saveField, saveGo);
  const list = el(doc, 'div', 'velm-history-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Versions');
  side.append(saveOpen, saveForm, list);

  const main = el(doc, 'div', 'velm-history-main');
  const frame = el(doc, 'div', 'velm-history-frame');
  const image = el(doc, 'img');
  image.hidden = true;
  image.decoding = 'async';
  const placeholder = el(doc, 'p', 'velm-history-placeholder', 'Loading versions…');
  frame.append(image, placeholder);
  const what = el(doc, 'p', 'velm-history-what');
  const changes = el(doc, 'p', 'velm-history-changes');
  changes.setAttribute('aria-live', 'polite');
  const confirm = el(doc, 'div', 'velm-history-confirm');
  confirm.hidden = true;
  const confirmWords = el(doc, 'p');
  const confirmActions = el(doc, 'div', 'velm-io-actions');
  const confirmNo = makeButton(doc, 'Cancel');
  const confirmYes = makeButton(doc, 'Restore', { kind: 'primary' });
  confirmActions.append(confirmNo, confirmYes);
  confirm.append(confirmWords, confirmActions);
  const progress = makeProgress(doc);
  main.append(frame, what, changes, confirm, progress.node);
  layout.append(side, main);
  dialog.body.append(layout);

  const restore = makeButton(doc, 'Restore this version', { kind: 'primary' });
  restore.disabled = true;
  const close = makeButton(doc, 'Close', { onClick: () => dialog.close() });
  dialog.actions.append(close, restore);

  const setPreview = (svg) => {
    if (state.previewUrl) win.URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
    if (!svg) {
      image.hidden = true;
      return;
    }
    state.previewUrl = win.URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    image.src = state.previewUrl;
    image.hidden = false;
    placeholder.hidden = true;
  };

  const showPlaceholder = (text) => {
    image.hidden = true;
    placeholder.hidden = false;
    placeholder.textContent = text;
  };

  const rows = new Map();
  const mark = () => {
    for (const [id, row] of rows) {
      row.setAttribute('aria-current', String(state.current && state.current.id === id));
      row.setAttribute('aria-selected', String(state.current && state.current.id === id));
    }
  };

  function draw() {
    list.textContent = '';
    rows.clear();
    if (!state.points.length) {
      list.append(el(doc, 'p', 'velm-history-empty',
        'No versions yet. One is kept every five minutes while the board changes — or save this one now.'));
      return;
    }
    for (const group of groupByDay(state.points)) {
      list.append(el(doc, 'p', 'velm-history-day', group.day));
      for (const point of group.points) {
        const row = el(doc, 'button', 'velm-history-point');
        row.type = 'button';
        row.setAttribute('role', 'option');
        if (point.automatic && !point.label) row.dataset.automatic = '';
        row.append(
          el(doc, 'span', 'velm-history-time', timeLabel(point.created, clock)),
          el(doc, 'span', 'velm-history-label', pointName(point)),
          el(doc, 'span', 'velm-history-sub', pointDetail(point, state.title)),
        );
        row.setAttribute('aria-label', `${pointName(point)}, ${whenLabel(point.created, clock)}, ${pointDetail(point, state.title)}`);
        row.addEventListener('click', () => void choose(point));
        row.addEventListener('keydown', (event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const order = [...rows.values()];
          const at = order.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1);
          if (order[at]) order[at].focus();
        });
        rows.set(point.id, row);
        list.append(row);
      }
    }
    mark();
  }

  async function load(selectId = null) {
    try {
      state.points = await listPoints(win, ctx.api, ctx.boardId, ctx.token);
    } catch (error) {
      state.points = [];
      draw();
      showPlaceholder(errorText(error));
      return;
    }
    draw();
    const next = state.points.find((point) => point.id === selectId) || state.points[0];
    if (next) await choose(next);
    else showPlaceholder('Nothing to show yet.');
  }

  async function choose(point) {
    if (state.busy) return;
    if (state.loading) state.loading.abort();
    const controller = new AbortController();
    state.loading = controller;
    state.current = point;
    state.opened = null;
    confirm.hidden = true;
    restore.disabled = true;
    mark();
    what.textContent = `${pointName(point)} — ${whenLabel(point.created, clock)}`;
    changes.textContent = '';
    showPlaceholder('Loading this version…');
    dialog.setError('');
    try {
      const bytes = await readPoint(win, ctx.api, ctx.boardId, ctx.token, point.id);
      if (controller.signal.aborted) return;
      const opened = await untilFree(win, () => mod.velm_point_open(bytes));
      if (controller.signal.aborted) return;
      if (!opened.ok) throw new Error(opened.error || 'That version could not be opened.');
      state.opened = { point, ...opened };
      changes.textContent = changesSentence(opened.changes, opened.title);
      const same = !opened.changes || (!opened.changes.brought_back && !opened.changes.removed
        && !opened.changes.changed && !opened.changes.retitled);
      restore.disabled = same || !ctx.canRestore;
      if (!ctx.canRestore) restore.title = 'This board cannot be changed from here.';
      if (!(opened.items > 0)) {
        setPreview('');
        showPlaceholder('This version has nothing on it.');
        return;
      }
      const svg = await previewSvg();
      if (controller.signal.aborted) return;
      setPreview(svg);
      if (!svg) {
        showPlaceholder(opened.items > 0 ? 'This version could not be drawn.' : 'This version has nothing on it.');
        return;
      }
      const pictures = Array.isArray(opened.pictures) ? opened.pictures : [];
      if (pictures.length && ctx.blobBase) {
        const added = await previewPictures(mod, ctx, pictures, controller.signal);
        if (added && !controller.signal.aborted && state.current === point) {
          const withPictures = await previewSvg();
          if (withPictures && !controller.signal.aborted) setPreview(withPictures);
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      showPlaceholder(errorText(error));
    } finally {
      if (state.loading === controller) state.loading = null;
    }
  }

  async function previewSvg() {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      let svg = '';
      try {
        svg = mod.velm_point_preview();
      } catch (error) {
        throw new Error(`The board stopped answering: ${errorText(error)}`);
      }
      if (svg) return svg;
      await nextFrame(win);
    }
    return '';
  }

  const lock = (on) => {
    state.busy = on;
    for (const control of [restore, close, saveOpen, saveGo, saveField, confirmYes, confirmNo, ...rows.values()]) {
      control.disabled = on;
    }
  };

  restore.addEventListener('click', () => {
    if (!state.opened) return;
    confirmWords.textContent = `Restore the version from ${whenLabel(state.opened.point.created, clock)}? `
      + `The board as it is now is saved as a version first, and ${undoKey} undoes the restore.`;
    confirm.hidden = false;
    confirmYes.focus();
  });
  confirmNo.addEventListener('click', () => {
    confirm.hidden = true;
    restore.focus();
  });
  confirmYes.addEventListener('click', async () => {
    const opened = state.opened;
    if (!opened || state.busy) return;
    lock(true);
    dialog.setError('');
    progress.set(0.2, 'Sending your latest changes…');
    try {
      const answer = await restoreOpened(mod, opened.point, {
        win,
        labelOptions: clock,
        keepNow: async (label) => {
          progress.set(0.5, 'Saving the board as it is now…');
          await savePoint(win, ctx.api, ctx.boardId, ctx.token, label);
          progress.set(0.8, 'Restoring…');
        },
      });
      if (answer.title && answer.title !== state.title) {
        win.dispatchEvent(new win.CustomEvent('velm:boardtitle', { detail: { title: answer.title } }));
      }
      lock(false);
      dialog.close(true);
      say(doc, answer.changed
        ? `Restored the version from ${whenLabel(opened.point.created, clock)}. ${undoKey} undoes it.`
        : 'The board was already at that version.');
    } catch (error) {
      lock(false);
      progress.hide();
      confirm.hidden = true;
      dialog.setError(errorText(error));
    }
  });

  saveOpen.addEventListener('click', () => {
    saveForm.hidden = false;
    saveOpen.hidden = true;
    saveField.value = '';
    saveField.focus();
  });
  const saveNow = async () => {
    const checked = checkLabel(saveField.value);
    if (!checked.ok) {
      dialog.setError(checked.error);
      saveField.focus();
      return;
    }
    lock(true);
    dialog.setError('');
    try {
      if (!(await flushEdits(mod, { win }))) {
        throw new Error('Your latest changes have not reached the server yet, so the version was not saved. Try again in a moment.');
      }
      const made = await savePoint(win, ctx.api, ctx.boardId, ctx.token, checked.label);
      lock(false);
      saveForm.hidden = true;
      saveOpen.hidden = false;
      say(doc, `Saved this version as “${made.label}”.`);
      await load(made.id);
    } catch (error) {
      lock(false);
      dialog.setError(errorText(error));
    }
  };
  saveGo.addEventListener('click', () => void saveNow());
  saveField.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void saveNow();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      saveForm.hidden = true;
      saveOpen.hidden = false;
      saveOpen.focus();
    }
  });

  try {
    const info = parseJson(typeof mod.velm_export_info === 'function' ? mod.velm_export_info('board') : '');
    if (info && typeof info.title === 'string') state.title = info.title;
  } catch {
    /* the title only decorates the list */
  }
  void load();
  close.focus();
}

/**
 * Mount History on a board page that can be edited: the Board menu's *History…* row and
 * `window.velmHistory.open()`. `mountArgs` is the viewer's `{ canvas, boardId, token, blobBase,
 * blobSuffix }`. Answers `{ open, unmount }`, or `null` when there is no server to keep versions.
 */
export function mountHistory(mod, {
  canvas,
  boardId,
  token = null,
  apiBase = null,
  blobBase = null,
  blobSuffix = '',
  document: docOption,
} = {}) {
  const doc = docOption || (canvas && canvas.ownerDocument) || globalThis.document;
  if (!mod || !doc || !boardId) return null;
  const win = doc.defaultView || globalThis;
  const api = resolveApiBase({ apiBase, blobBase }, win.location ? win.location.href : 'http://localhost/');
  if (!api) return null;
  if (typeof mod.velm_point_open !== 'function' || typeof mod.velm_point_restore !== 'function') {
    console.warn('velm history: this build has no velm_point_open(); history stays off.');
    return null;
  }
  ensureStyle(doc);
  let canRestore = true;
  try {
    canRestore = typeof mod.can_edit !== 'function' || mod.can_edit() !== 'no';
  } catch {
    canRestore = false;
  }
  const ctx = { doc, win, api, boardId, token, blobBase, blobSuffix, canRestore, dialog: null };
  const open = () => {
    if (ctx.dialog) return;
    try {
      openHistory(mod, ctx);
    } catch (error) {
      say(doc, errorText(error), 'error');
    }
  };
  let removeRow = () => {};
  let live = true;
  import('./chrome.js')
    .then((chrome) => {
      if (!live || typeof chrome.addBoardAction !== 'function') return;
      // Its own group, as in the desktop's Board menu (`command.rs` `Menu::Board`).
      removeRow = chrome.addBoardAction({ id: 'history', label: 'History…', run: open, order: 50, separator: true });
    })
    .catch(() => {});
  const door = { open };
  win.velmHistory = door;
  return {
    open,
    unmount() {
      live = false;
      removeRow();
      if (ctx.dialog) ctx.dialog.close(true);
      if (win.velmHistory === door) delete win.velmHistory;
    },
  };
}
