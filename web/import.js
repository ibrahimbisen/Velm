// Import from Miro, from a browser tab — the desktop's two verbs, at parity.
//
// **⌘V of a Miro board pastes it into the board in front of you** (`vellum-app` `actions.rs`
// `paste_aimed(PasteAim::Pointer)`): "Importing from Miro…" at once, then the items land centred
// on the pointer, selected, as one undo step, and the toast says how many came across and how
// many arrived without their pictures. A browser cannot run the importer (it needs the blob
// store), so the payload goes to `POST /api/v1/import/convert`, which imports it into a board
// that is never saved and answers its bytes, and `velm_paste_board`
// (`crates/vellum-web/src/download/miro.rs`) copies the items in with the board's own paste.
//
// **Board ▸ Import from Miro… makes a new board** — the desktop's four steps, its optional `.rtb`
// backup (uploaded once to `POST /api/v1/archives`, after which every import finds its pictures),
// its name filled in from a backup that matches what was copied (`POST /api/v1/import/peek`), and
// its *Create and paste* (`POST /api/v1/import`). `mountImportPanel` is that panel on its own, for
// the library page too:
//
//     const panel = mountImportPanel(container, { base, token, onCreated: (board) => open(board) });
//
// Rules this file keeps with the rest of `web/`: a payload and a board's name are other people's
// words and only reach the DOM through `textContent`; colours are `var(--velm-*)`; in a host the
// token is `null` and `embed.js` authorises every request, so no `?token=` is ever put in a URL.

import {
  authHeaders,
  el,
  ensureIoStyle,
  errorText,
  makeButton,
  modifier,
  openDialog,
  resolveApiBase,
  say,
  untilFree,
} from './export.js';
import { openBoardElsewhere } from './search.js';

const STYLE_ID = 'velm-import-style';

/** The two spellings of Miro's marker: raw, and escaped inside an attribute. */
export const MIRO_MARKERS = Object.freeze(['<--(miro-data-v', '&lt;--(miro-data-v']);

/** The desktop's fallback name (`actions.rs` `clipboard_board_name`). */
export const FALLBACK_NAME = 'Miro import';

/** The server's bound on a title (`paste.rs` `MAX_TITLE`). */
export const MAX_NAME = 120;

const CSS = `
/* Import from Miro (import.js). Tokens only; the classes are structural and VH may restyle them
   freely. Built on export.js's velm-io-* kit. */
.velm-import { display: flex; flex-direction: column; gap: var(--velm-space-3); }
.velm-import-intro { margin: 0; color: var(--velm-text-secondary); }
.velm-import-steps { display: flex; flex-direction: column; gap: var(--velm-space-2); margin: 0; padding: 0; list-style: none; counter-reset: velm-step; }
.velm-import-step {
  display: grid; grid-template-columns: auto 1fr auto; column-gap: var(--velm-space-3); row-gap: var(--velm-space-2);
  align-items: start; padding: var(--velm-space-3); border-radius: var(--velm-radius-md);
  background: var(--velm-surface); box-shadow: inset 0 0 0 1px var(--velm-border);
  counter-increment: velm-step;
}
.velm-import-step::before {
  content: counter(velm-step);
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; border-radius: var(--velm-radius-pill);
  background: var(--velm-accent-soft); color: var(--velm-accent-text);
  font-size: var(--velm-size-meta); font-weight: var(--velm-weight-semibold); font-variant-numeric: tabular-nums;
}
.velm-import-step[data-where]::after {
  grid-column: 3; grid-row: 1; align-self: center;
  content: attr(data-where);
  color: var(--velm-text-muted); font-size: var(--velm-size-caption); font-weight: var(--velm-weight-semibold);
  letter-spacing: var(--velm-tracking-caps); text-transform: uppercase;
}
.velm-import-what { margin: 0; align-self: center; font-weight: var(--velm-weight-medium); }
.velm-import-why-toggle {
  grid-column: 2; justify-self: start; padding: 0; border: 0; background: none;
  color: var(--velm-accent-text); font: inherit; font-size: var(--velm-size-meta); cursor: default;
}
.velm-import-why-toggle:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; border-radius: var(--velm-radius-xs); }
.velm-import-why { grid-column: 2 / -1; margin: 0; color: var(--velm-text-secondary); font-size: var(--velm-size-meta); }
.velm-import-why[hidden] { display: none; }
.velm-import-body { grid-column: 2 / -1; display: flex; flex-direction: column; gap: var(--velm-space-2); min-width: 0; }
.velm-import-said { margin: 0; color: var(--velm-text-muted); font-size: var(--velm-size-meta); overflow-wrap: anywhere; }
.velm-import-said[data-tone="good"] { color: var(--velm-success-text); }
.velm-import-said[data-tone="bad"] { color: var(--velm-danger-text); }
.velm-import-said:empty { display: none; }
.velm-import-paste {
  display: flex; align-items: center; justify-content: center; min-height: 72px; box-sizing: border-box;
  padding: var(--velm-space-3); border-radius: var(--velm-radius-md);
  background: var(--velm-field); color: var(--velm-text-secondary);
  box-shadow: inset 0 0 0 1px var(--velm-border-strong); text-align: center; cursor: text;
  overflow: hidden; white-space: nowrap; caret-color: transparent;
}
.velm-import-paste:empty::before { content: attr(data-empty); }
.velm-import-paste:focus { outline: 2px solid var(--velm-focus); outline-offset: 0; color: var(--velm-text); }
.velm-import-paste[data-ready] { background: var(--velm-success-soft); color: var(--velm-success-text); box-shadow: none; }
.velm-import-name { display: flex; flex-direction: column; gap: var(--velm-space-1); }
.velm-import-name span { color: var(--velm-text-secondary); font-size: var(--velm-size-meta); }
.velm-import-file { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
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

/** Whether clipboard HTML carries a Miro board — the desktop's `looks_like_miro`, both spellings. */
export function isMiroPayload(html) {
  return typeof html === 'string' && MIRO_MARKERS.some((marker) => html.includes(marker));
}

/** The `X-Velm-Import` header `convert` answers with, validated; `null` without one. */
export function parseImportHeader(value) {
  if (typeof value !== 'string' || !value) return null;
  let raw;
  try {
    raw = JSON.parse(value);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const n = (key) => (Number.isFinite(Number(raw[key])) ? Math.max(0, Math.floor(Number(raw[key]))) : 0);
  return {
    items: n('items'),
    degraded: n('degraded'),
    missing: n('missing_assets'),
    archiveMatched: raw.archive_matched === true,
    source: typeof raw.source_board_id === 'string' ? raw.source_board_id : null,
  };
}

const count = (n, one, many) => `${Number(n).toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * The toast after an import — the desktop's "imported N items from Miro, M without their
 * assets", with "pictures" for "assets", which is what they are.
 */
export function importedSentence({ items = 0, missing = 0, title = '' } = {}) {
  const head = `Imported ${count(items, 'item', 'items')} from Miro${title ? ` into “${title}”` : ''}`;
  return missing > 0 ? `${head}, ${Number(missing).toLocaleString('en-US')} without their pictures.` : `${head}.`;
}

/** A board name the server keeps as given: trimmed, at most `MAX_NAME` characters, or the fallback. */
export function cleanName(name) {
  // eslint-disable-next-line no-control-regex
  const text = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? Array.from(text).slice(0, MAX_NAME).join('') : FALLBACK_NAME;
}

/** Whether an event's target is somewhere the person is typing — a paste there is theirs. */
export function isTyping(target) {
  if (!target) return false;
  const tag = typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target.isContentEditable);
}

/** ⌘ on Apple devices, Ctrl+ elsewhere (the kit's, in `export.js`). */
export { modifier };

/** A status the import routes answered instead of a board, as a sentence. */
export function importFailure(status, words = '') {
  const said = String(words || '').trim();
  if (status === 400 && said && said.length < 200) {
    return said.charAt(0).toUpperCase() + said.slice(1) + (said.endsWith('.') ? '' : '.');
  }
  if (status === 401 || status === 403) return 'This server did not accept the sign-in.';
  if (status === 404 || status === 405) return 'This server cannot import from Miro yet.';
  if (status === 413) return 'That is larger than this server takes.';
  return `The server did not answer (HTTP ${status}).`;
}

// ─────────────────────────────────────────────────────────────────────── the server

async function post(win, url, token, body, contentType, signal) {
  const fetcher = win.fetch.bind ? win.fetch.bind(win) : win.fetch;
  try {
    return await fetcher(url, {
      method: 'POST',
      cache: 'no-store',
      headers: authHeaders(token, { 'Content-Type': contentType }),
      body,
      signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    throw new Error('The server could not be reached.');
  }
}

async function failure(response) {
  let words = '';
  try {
    words = await response.text();
  } catch {
    /* no body */
  }
  return new Error(importFailure(response.status, words));
}

/** `POST /api/v1/import/convert`: the payload as a board's bytes, and the import's summary. */
export async function convertPayload({ win = globalThis, base, token = null, html, signal } = {}) {
  const response = await post(win, new URL('api/v1/import/convert', base).href, token, html, 'text/html; charset=utf-8', signal);
  if (!response.ok) throw await failure(response);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error('The server answered with an empty board.');
  return { bytes, summary: parseImportHeader(response.headers.get('x-velm-import')) };
}

/** `POST /api/v1/import/peek`: `{ miro, boardId, name, widgets }`, or `null` from a server without it. */
export async function peekPayload({ win = globalThis, base, token = null, html, signal } = {}) {
  const response = await post(win, new URL('api/v1/import/peek', base).href, token, html, 'text/html; charset=utf-8', signal);
  if (response.status === 404 || response.status === 405) return null;
  if (!response.ok) throw await failure(response);
  const raw = await response.json().catch(() => null);
  if (!raw || typeof raw !== 'object') return null;
  return {
    miro: raw.miro === true,
    boardId: typeof raw.board_id === 'string' ? raw.board_id : null,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
    widgets: Number.isFinite(Number(raw.widgets)) ? Number(raw.widgets) : 0,
  };
}

/** `POST /api/v1/archives`: keep a `.rtb` backup. Answers `{ id, boards: [{name, id}], bytes }`. */
export async function uploadArchive({ win = globalThis, base, token = null, file, signal } = {}) {
  const response = await post(win, new URL('api/v1/archives', base).href, token, file, 'application/octet-stream', signal);
  if (!response.ok) throw await failure(response);
  const raw = await response.json().catch(() => null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.boards)) {
    throw new Error('The server answered with something this page cannot read.');
  }
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    boards: raw.boards
      .filter((board) => board && typeof board.name === 'string')
      .map((board) => ({ name: board.name, id: typeof board.id === 'string' ? board.id : null })),
    bytes: Number(raw.bytes) || 0,
  };
}

/** `POST /api/v1/import?title=`: a new board from the payload. Answers the server's summary. */
export async function createFromPayload({ win = globalThis, base, token = null, html, name, signal } = {}) {
  // ⚠ `encodeURIComponent`: `velmd` reads `+` in a query as a literal plus, so a title written
  // by `URLSearchParams` ("Miro+import") would arrive with plus signs in it.
  const url = `${new URL('api/v1/import', base).href}?title=${encodeURIComponent(cleanName(name))}`;
  const response = await post(win, url, token, html, 'text/html; charset=utf-8', signal);
  if (!response.ok) throw await failure(response);
  const made = await response.json().catch(() => null);
  if (!made || typeof made.id !== 'string' || !made.id) {
    throw new Error('The server answered with something this page cannot read.');
  }
  return {
    id: made.id,
    title: typeof made.title === 'string' && made.title ? made.title : cleanName(name),
    items: Number(made.items) || 0,
    degraded: Number(made.degraded) || 0,
    missing: Number(made.missing_assets) || 0,
    recovered: Number(made.assets_recovered) || 0,
  };
}

/**
 * Paste a Miro payload into the open board: convert on the server, then `velm_paste_board`.
 * Answers `{ items, missing }`. `aim()` is called just before the paste lands.
 */
export async function pasteMiro(mod, { win = globalThis, base, token = null, html, aim = () => {}, signal } = {}) {
  const { bytes, summary } = await convertPayload({ win, base, token, html, signal });
  aim();
  const answer = await untilFree(win, () => mod.velm_paste_board(bytes));
  if (!answer.ok) throw new Error(answer.error || 'Nothing was pasted.');
  return { items: Number(answer.items) || 0, missing: summary ? summary.missing : 0 };
}

// ─────────────────────────────────────────────────────────────────────── the panel

/**
 * The desktop's *Import from Miro* steps, as a panel: optional `.rtb`, paste, name, *Create and
 * paste*. `base` (or `apiBase`) is the API base. `onCreated({ id, title, items, missing })` runs
 * once the board exists. Answers `{ element, submit, focus, unmount }`.
 */
export function mountImportPanel(container, {
  base: baseOption = null,
  apiBase = null,
  token = null,
  onCreated = null,
  document: docOption,
  navigator: navOption,
} = {}) {
  const doc = docOption || (container && container.ownerDocument) || globalThis.document;
  const base = baseOption || apiBase;
  if (!container || !doc || !base) return null;
  const win = doc.defaultView || globalThis;
  ensureStyle(doc);
  const key = modifier(navOption || win.navigator);
  const state = { html: null, peeked: null, nameTouched: false, busy: false, live: true, controller: null };

  const root = el(doc, 'div', 'velm-import');
  root.append(el(doc, 'p', 'velm-import-intro',
    'Velm brings a Miro board across through your clipboard. Two steps happen in Miro, two here.'));
  const steps = el(doc, 'ol', 'velm-import-steps');

  const step = (what, why, where) => {
    const item = el(doc, 'li', 'velm-import-step');
    if (where) item.dataset.where = where;
    item.append(el(doc, 'p', 'velm-import-what', what));
    const toggle = el(doc, 'button', 'velm-import-why-toggle', 'Why?');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    const words = el(doc, 'p', 'velm-import-why', why);
    words.hidden = true;
    words.id = `velm-import-why-${Math.random().toString(36).slice(2)}`;
    toggle.setAttribute('aria-controls', words.id);
    toggle.addEventListener('click', () => {
      words.hidden = !words.hidden;
      toggle.setAttribute('aria-expanded', String(!words.hidden));
      toggle.textContent = words.hidden ? 'Why?' : 'Hide';
    });
    item.append(toggle, words);
    const body = el(doc, 'div', 'velm-import-body');
    item.append(body);
    steps.append(item);
    return body;
  };

  step(`In Miro, open the board you want and press ${key}A`,
    `Select all. Velm copies what is selected, so anything left unselected does not come across. ${key}A takes the whole board, including what is scrolled off screen.`,
    'In Miro');
  step(`Still in Miro, press ${key}C`,
    'Copy. This puts every widget — the notes, the text, the drawings, the links and exactly where each one sits — onto your clipboard. Velm reads it from there and sends it only to your own Velm server; no Miro account is needed.',
    'In Miro');

  const archiveBody = step('Optional: choose the board’s .rtb backup',
    'The clipboard carries the layout but not the pictures — Miro leaves those out. A .rtb backup, downloaded from Miro under Board ▸ Export, is where the pictures come from. Skip it and the board arrives complete except for its pictures. Velm keeps the backup, so a later import of the same board finds them too.',
    'Here');
  const file = el(doc, 'input', 'velm-import-file');
  file.type = 'file';
  file.accept = '.rtb,application/zip';
  file.tabIndex = -1;
  file.setAttribute('aria-hidden', 'true');
  const choose = makeButton(doc, 'Choose backup…');
  const archiveSaid = el(doc, 'p', 'velm-import-said');
  archiveSaid.setAttribute('aria-live', 'polite');
  const chooseRow = el(doc, 'div', 'velm-io-actions');
  chooseRow.style.justifyContent = 'flex-start';
  chooseRow.append(choose);
  archiveBody.append(chooseRow, archiveSaid, file);

  const pasteBody = step('Paste here, name the new board, and press Create and paste',
    'The board is created first and pasted into, so nothing lands in the board you have open now. If one of your backups matches what you copied, its real name is filled in for you.',
    'Here');
  // ⚠ `contenteditable`, because a browser only fires `paste` at something that can take one —
  // Safari in particular. Nothing is ever inserted: the paste is read and prevented, typing and
  // dropping are refused, and the words in the box are a pseudo-element, not text in it.
  const drop = el(doc, 'div', 'velm-import-paste');
  drop.contentEditable = 'true';
  drop.dataset.empty = `Click here, then press ${key}V`;
  drop.setAttribute('role', 'textbox');
  drop.setAttribute('aria-multiline', 'false');
  drop.setAttribute('aria-label', `Paste the Miro board here with ${key}V`);
  drop.spellcheck = false;
  const refuse = (event) => {
    if (event.inputType === 'insertFromPaste') return;
    event.preventDefault();
  };
  drop.addEventListener('beforeinput', refuse);
  drop.addEventListener('drop', (event) => event.preventDefault());
  drop.addEventListener('input', () => {
    if (drop.textContent) drop.textContent = '';
  });
  const pasteSaid = el(doc, 'p', 'velm-import-said');
  pasteSaid.setAttribute('aria-live', 'polite');
  const nameLabel = el(doc, 'label', 'velm-import-name');
  const nameField = el(doc, 'input', 'velm-io-field');
  nameField.type = 'text';
  nameField.value = FALLBACK_NAME;
  nameField.maxLength = MAX_NAME;
  nameField.autocomplete = 'off';
  nameField.spellcheck = false;
  nameLabel.append(el(doc, 'span', '', 'Board name'), nameField);
  pasteBody.append(drop, pasteSaid, nameLabel);

  const error = el(doc, 'p', 'velm-io-error');
  error.setAttribute('role', 'alert');
  const create = makeButton(doc, 'Create and paste', { kind: 'primary' });
  create.disabled = true;
  const actions = el(doc, 'div', 'velm-io-actions');
  actions.append(create);
  root.append(steps, error, actions);
  container.append(root);

  const tell = (node, text, tone = '') => {
    node.textContent = text || '';
    if (tone) node.dataset.tone = tone;
    else delete node.dataset.tone;
  };

  const suggest = (name) => {
    if (!state.nameTouched) nameField.value = name || FALLBACK_NAME;
  };

  const peek = async () => {
    if (!state.html) return;
    try {
      const peeked = await peekPayload({ win, base, token, html: state.html });
      if (!state.live) return;
      state.peeked = peeked;
      if (peeked && peeked.miro) {
        suggest(peeked.name);
        const from = peeked.name ? `Miro board “${peeked.name}”` : 'a Miro board';
        tell(pasteSaid, `Ready: ${count(peeked.widgets, 'item', 'items')} from ${from}.`, 'good');
      } else if (peeked && !peeked.miro) {
        state.html = null;
        drop.removeAttribute('data-ready');
        drop.dataset.empty = `Click here, then press ${key}V`;
        create.disabled = true;
        tell(pasteSaid, `That is not a Miro board. In Miro, press ${key}A and then ${key}C, and paste here again.`, 'bad');
      }
    } catch (problem) {
      if (state.live) tell(pasteSaid, errorText(problem), 'bad');
    }
  };

  drop.addEventListener('paste', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (state.busy) return;
    const html = event.clipboardData ? event.clipboardData.getData('text/html') || '' : '';
    error.textContent = '';
    if (!isMiroPayload(html)) {
      state.html = null;
      drop.removeAttribute('data-ready');
      drop.dataset.empty = `Click here, then press ${key}V`;
      create.disabled = true;
      tell(pasteSaid, `That paste is not a Miro board. In Miro, press ${key}A and then ${key}C, and paste here again.`, 'bad');
      return;
    }
    state.html = html;
    drop.dataset.ready = '';
    drop.dataset.empty = 'Miro board pasted';
    create.disabled = false;
    tell(pasteSaid, 'Reading what you copied…');
    void peek();
  });
  // A box that takes a paste and nothing else: a typed letter here would be lost, so it is not
  // taken, and the box says what it is for instead.
  drop.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && state.html) {
      event.preventDefault();
      nameField.focus();
    }
  });

  nameField.addEventListener('input', () => {
    state.nameTouched = true;
  });
  nameField.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void submit();
    }
  });

  choose.addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const chosen = file.files && file.files[0];
    file.value = '';
    if (!chosen || state.busy) return;
    state.busy = true;
    choose.disabled = true;
    const megabytes = Math.max(1, Math.round(chosen.size / (1024 * 1024)));
    tell(archiveSaid, `Uploading “${chosen.name}” (${megabytes} MB)…`);
    try {
      const kept = await uploadArchive({ win, base, token, file: chosen });
      if (!state.live) return;
      const named = kept.boards.length ? kept.boards[kept.boards.length - 1].name : 'Miro backup';
      tell(archiveSaid, `Attached the backup for “${named}”.`, 'good');
      // Read again after the attach, as the desktop does: a backup just attached names the board.
      await peek();
    } catch (problem) {
      if (state.live) tell(archiveSaid, errorText(problem), 'bad');
    } finally {
      state.busy = false;
      choose.disabled = false;
    }
  });

  async function submit() {
    if (state.busy) return;
    if (!state.html) {
      error.textContent = `Paste the Miro board into the box first (${key}V).`;
      drop.focus();
      return;
    }
    state.busy = true;
    create.disabled = true;
    choose.disabled = true;
    nameField.disabled = true;
    error.textContent = '';
    const controller = new AbortController();
    state.controller = controller;
    const previous = create.textContent;
    create.textContent = 'Bringing it across…';
    try {
      const made = await createFromPayload({ win, base, token, html: state.html, name: nameField.value, signal: controller.signal });
      if (!state.live) return;
      state.html = null;
      if (typeof onCreated === 'function') onCreated(made);
    } catch (problem) {
      if (problem && problem.name === 'AbortError') return;
      if (state.live) error.textContent = errorText(problem);
    } finally {
      state.busy = false;
      state.controller = null;
      if (state.live) {
        create.textContent = previous;
        create.disabled = !state.html;
        choose.disabled = false;
        nameField.disabled = false;
      }
    }
  }
  create.addEventListener('click', () => void submit());

  return {
    element: root,
    submit,
    focus: () => drop.focus(),
    busy: () => state.busy,
    unmount() {
      state.live = false;
      if (state.controller) state.controller.abort();
      root.remove();
    },
  };
}

// ─────────────────────────────────────────────────────────────────────── on a board

/**
 * Mount Miro import on a board page that can be edited: ⌘V of a Miro board into this board, and
 * the Board menu's *Import from Miro…*. `mountArgs` is the viewer's `{ canvas, boardId, token,
 * blobBase, blobSuffix }`. Answers `{ open, unmount }`, or `null` without a server.
 */
export function mountImport(mod, { canvas, token = null, apiBase = null, blobBase = null, document: docOption } = {}) {
  const doc = docOption || (canvas && canvas.ownerDocument) || globalThis.document;
  if (!mod || !doc) return null;
  const win = doc.defaultView || globalThis;
  const base = resolveApiBase({ apiBase, blobBase }, win.location ? win.location.href : 'http://localhost/');
  if (!base) return null;
  ensureStyle(doc);
  const state = { live: true, busy: false, pointer: null, dialog: null };

  // Where a ⌘V lands: under the pointer when it is over the board, the middle of the board when
  // it is not — the desktop's rule, since it does not aim a paste at a pointer over its chrome.
  const onMove = (event) => {
    state.pointer = { x: event.clientX, y: event.clientY };
  };
  const onLeave = () => {
    state.pointer = null;
  };
  if (canvas) {
    canvas.addEventListener('pointermove', onMove, { passive: true });
    canvas.addEventListener('pointerleave', onLeave);
  }
  const aim = () => {
    if (typeof mod.velm_note_paste_aim !== 'function') return;
    let point = state.pointer;
    if (!point && canvas && typeof canvas.getBoundingClientRect === 'function') {
      const rect = canvas.getBoundingClientRect();
      point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    if (point) {
      try {
        mod.velm_note_paste_aim(point.x, point.y);
      } catch {
        /* the paste falls back to the middle of the screen */
      }
    }
  };

  const onPaste = (event) => {
    if (!state.live || event.defaultPrevented) return;
    if (isTyping(event.target)) return;
    const html = event.clipboardData ? event.clipboardData.getData('text/html') : '';
    if (!isMiroPayload(html)) return;
    // Taken before `pictures.js` and the board's own paste see it: a Miro copy also carries plain
    // text, and pasting that as a sticky beside the import would be two pastes for one ⌘V.
    event.preventDefault();
    event.stopPropagation();
    if (typeof mod.velm_paste_board !== 'function') {
      say(doc, 'This build of the board cannot paste a Miro board yet; use Board ▸ Import from Miro.');
      return;
    }
    if (state.busy) {
      say(doc, 'Still bringing in the last paste from Miro…');
      return;
    }
    state.busy = true;
    say(doc, 'Importing from Miro…');
    pasteMiro(mod, { win, base, token, html, aim })
      .then((done) => say(doc, importedSentence(done)))
      .catch((error) => say(doc, errorText(error), 'error'))
      .finally(() => {
        state.busy = false;
      });
  };
  // Capture, so it runs before every bubbling `paste` listener on the page.
  win.addEventListener('paste', onPaste, true);

  const open = () => {
    if (state.dialog) return;
    let panel = null;
    const dialog = openDialog(doc, {
      title: 'Import from Miro',
      canClose: () => !(panel && panel.busy()),
      onClose: () => {
        if (panel) panel.unmount();
        state.dialog = null;
      },
    });
    state.dialog = dialog;
    panel = mountImportPanel(dialog.body, {
      base,
      token,
      document: doc,
      onCreated: (made) => {
        dialog.close(true);
        say(doc, importedSentence({ items: made.items, missing: made.missing, title: made.title }));
        const where = openBoardElsewhere(win, { id: made.id, title: made.title }, { token });
        if (where === 'unanswered') say(doc, `Made “${made.title}”. Open it from the library.`);
      },
    });
    if (panel) panel.focus();
  };

  let removeRow = () => {};
  import('./chrome.js')
    .then((chrome) => {
      if (!state.live || typeof chrome.addBoardAction !== 'function') return;
      // The desktop's Board menu (`vellum-ui` `command.rs` `Menu::Board`): Import from Miro… closes
      // its first group, after New board (10) and Open board (11); Export (40) and History… (50)
      // are a group each. The orders are those positions, so a row added later lands in its group.
      removeRow = chrome.addBoardAction({ id: 'import-miro', label: 'Import from Miro…', run: open, order: 12 });
    })
    .catch(() => {});

  return {
    open,
    unmount() {
      state.live = false;
      removeRow();
      win.removeEventListener('paste', onPaste, true);
      if (canvas) {
        canvas.removeEventListener('pointermove', onMove);
        canvas.removeEventListener('pointerleave', onLeave);
      }
      if (state.dialog) state.dialog.close(true);
    },
  };
}
