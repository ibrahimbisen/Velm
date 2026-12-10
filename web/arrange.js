// Edit ▸ Arrange, View ▸ Zoom to selection, Board ▸ Save as…, and the clipboard between board
// tabs — the desktop's commands that the board page did not have (VP-ARRANGE).
//
// # What is where
//
// - **The verbs are Rust.** `crates/vellum-project/src/arrange.rs` holds the desktop's own
//   bodies (`ActiveState::reorder`, `group`, `ungroup`, `align`, `distribute`,
//   `selection_bounds`) and its command table — labels, chords, the submenu's order and every
//   availability rule — tested there against `vellum_ui::Command` itself.
//   `crates/vellum-web/src/arrange.rs` runs them as one undo step each and answers JSON. This
//   file builds no label and decides no rule of its own: it asks `velm_arrange_menu()` for the
//   rows and `velm_arrange_context()` for which are greyed and why.
// - **The menus are other modules'.** The selection's right-click menu is `tools.js`'s; this
//   file adds to it through the hook `tools.js` calls (`window.velmMenuExtras`) — the desktop's
//   *Arrange ▸* submenu where `tools.js` had its two inline rows, and *Zoom to selection* after
//   the padlock, as `vellum_ui::context_menu::rows` lays them out. The Board menu and the zoom
//   menu are `chrome.js`'s, reached through `addBoardAction` and `addZoomAction`.
// - **The keys** are the desktop's (`vellum_ui::Command::shortcut`): ⌘] and ⌘[ (forward,
//   backward), ⌘G and ⇧⌘U (group, ungroup), ⇧⌘2 (zoom to selection), ⇧⌘S (save as). ⇧⌘] ⇧⌘[,
//   ⇧⌘L and ⌥⌘L are `tools.js`'s already. As on the desktop, a chord for a greyed command is
//   taken and does nothing, and none of them is the caret's: with a word half typed, ⌘]
//   settles the word and brings the item forward, as the desktop's `settle()` does first.
//
// # Save as…
//
// The desktop's dialog — "Save as", the board's name, *Save a copy* — and what its button
// says: the board as it is now (every edit flushed to the server first, as the desktop's
// `flush_board`), duplicated (`POST …/duplicate`), the copy given the name
// (`POST …/rename`), and the copy opened (`velm:open-board`, which the shell answers with a
// tab). ⚠ The desktop's answer to that dialog is `Ask::RenameBoard`, which renames the open
// board and makes no copy — a bug, reported to VNATIVE (coordination.md, 18:30); this does what
// the dialog says.
//
// # The clipboard between board tabs
//
// The desktop's clipboard is the application's: a copy in one board pastes in another. Every
// board tab here is its own page with its own wasm, and `clip.rs`'s clipboard is the tab's. So
// what a tab copies travels, packed as a small board (`velm_clip_payload`, see `carry.rs`):
//
// - **on the system clipboard**, as `application/x-velm-items` beside `pictures.js`'s own
//   marker, so ⌘V in another tab — or another window — pastes the items, at the pointer,
//   selected, one undo step, exactly as a paste of its own copy;
// - **to every other tab of this server** over a `BroadcastChannel`, where each `hold`s it, so
//   the menu's *Paste* (which reads the tab's own clipboard, as the desktop's reads the app's)
//   pastes the latest copy made in any tab, and a tab opened later asks for it.
//
// A copy is noticed by `velm_clip_generation()` moving: around a `copy`/`cut` event (⌘C, ⌘X,
// and the menu's Copy and Cut, which raise one through `execCommand`), and on a short poll
// for a copy that raised none. What arrives is checked whole in Rust before anything is held.
//
// Rules this file keeps, as the rest of `web/` does: text is set with `textContent`; colours
// and shapes come from `tokens.css` (`var(--velm-*)`) and nowhere else; every wasm call is
// guarded, because `panic = "abort"` turns a throw into a module that throws for ever.

import { ICONS, svg } from './icons.js';
import { addBoardAction, addZoomAction, shortcutLabel } from './chrome.js';

/** The system clipboard type a copy's items travel under, beside `pictures.js`'s marker. */
export const ITEMS_TYPE = 'application/x-velm-items';
/** The `BroadcastChannel` the tabs of one server share. */
export const CHANNEL = 'velm-clipboard';
/** The envelope's version. A payload of another version is not read. */
export const PAYLOAD_VERSION = 1;
/** The most packed bytes put on the system clipboard (base64 makes it a third larger). */
export const MAX_CLIPBOARD_BYTES = 8 * 1024 * 1024;
/** The most packed bytes sent to or taken from another tab: `carry.rs`'s cap. */
export const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
/** How often a copy that raised no event is looked for. */
export const POLL_MS = 400;
/** How long Save as waits for this tab's edits to reach the server. */
export const FLUSH_LIMIT_MS = 8000;
/** How long the pointer may rest on another row before *Arrange ▸* closes. */
export const HOVER_CLOSE_MS = 250;
/** A board's longest name, as velmd counts it (`manage.rs` `MAX_NAME`). */
export const MAX_NAME = 200;

/** The desktop's sentence when Save as has no saved board to copy (`actions.rs`). */
export const NO_FILE = 'This board has no file yet, so there is nothing to copy';

const IS_MAC = typeof navigator !== 'undefined'
  && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');

/**
 * The chords this file binds, by the id it runs — for the palette's and the shortcut sheet's
 * key column (`commands.js` `registerCommand`'s `keys`). Front and back are `tools.js`'s and
 * reach the sheet from `commands.js`'s own `WEB_KEYS`.
 */
export const OWN_CHORDS = Object.freeze({
  bring_forward: 'Mod+]',
  send_backward: 'Mod+[',
  group: 'Mod+G',
  ungroup: 'Mod+Shift+U',
  zoom_to_selection: 'Mod+Shift+2',
  save_as: 'Mod+Shift+S',
});

/**
 * The palette's names (`vellum_ui::Command` variants, as `commands.js` keys them) for the
 * commands this file runs, and the id each is run by here.
 */
export const PALETTE_IDS = Object.freeze({
  BringToFront: 'bring_to_front',
  BringForward: 'bring_forward',
  SendBackward: 'send_backward',
  SendToBack: 'send_to_back',
  Group: 'group',
  Ungroup: 'ungroup',
  AlignLeft: 'align_left',
  AlignCenterHorizontal: 'align_centre',
  AlignRight: 'align_right',
  AlignTop: 'align_top',
  AlignMiddleVertical: 'align_middle',
  AlignBottom: 'align_bottom',
  DistributeHorizontally: 'distribute_horizontally',
  DistributeVertically: 'distribute_vertically',
  ZoomToSelection: 'zoom_to_selection',
  SaveAs: 'save_as',
});

// ─────────────────────────────────────────────────────────────── pure decisions

/**
 * The command a key chord runs here, or `null` — `vellum_ui::Command::shortcut` for the six
 * this file binds. `Mod` is ⌘ on a Mac and Ctrl elsewhere (`Modifiers::COMMAND`), and the
 * other one must not be held. The physical key is read as well as the character, so a layout
 * whose ⇧2 is not `@` still zooms, as `tools.js` reads its bracket keys.
 */
export function chordCommand(event, mac = IS_MAC) {
  if (!event) return null;
  const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!command || event.altKey) return null;
  const shift = Boolean(event.shiftKey);
  const code = String(event.code || '');
  const key = String(event.key || '').toLowerCase();
  if (!shift && (code === 'BracketRight' || key === ']')) return 'bring_forward';
  if (!shift && (code === 'BracketLeft' || key === '[')) return 'send_backward';
  if (!shift && (code === 'KeyG' || key === 'g')) return 'group';
  if (shift && (code === 'KeyU' || key === 'u')) return 'ungroup';
  if (shift && (code === 'Digit2' || key === '2' || key === '@')) return 'zoom_to_selection';
  if (shift && (code === 'KeyS' || key === 's')) return 'save_as';
  return null;
}

/** Whether a key or clipboard event comes from a field being typed in. */
export function isTypingTarget(target) {
  const tag = target && target.tagName ? String(target.tagName).toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target && target.isContentEditable);
}

/**
 * Whether the key comes from the on-canvas caret's own field — `tools.js`'s off-screen
 * `textarea`, hidden from assistive technology — while a text session is open. Its chords are
 * the board's: the desktop's text session claims only Select all, Cut, Copy and Paste.
 */
export function isCaretField(target, caretOpen) {
  return Boolean(caretOpen) && Boolean(target) && String(target.tagName || '').toLowerCase() === 'textarea'
    && typeof target.getAttribute === 'function' && target.getAttribute('aria-hidden') === 'true';
}

/** Whether a dialog owns the keyboard (`tools.js`'s and `chrome.js`'s rule, the same words). */
export function dialogOwnsKeys(event) {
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

/** Bytes as base64, in slices, so a large copy does not overflow the argument list. */
export function toBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let at = 0; at < bytes.length; at += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(at, at + step));
  }
  return btoa(binary);
}

/** base64 as bytes, or `null` for text that is not base64. */
export function fromBase64(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  let binary;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The system clipboard's envelope for a copy: which tab made it, when, and the packed items. */
export function wrapPayload({ source, at, bytes }) {
  return JSON.stringify({ v: PAYLOAD_VERSION, kind: 'velm-items', source, at, board: toBase64(bytes) });
}

/**
 * An envelope read back, or `null` for anything that is not one: `{ source, at, bytes }`. Only
 * the envelope is checked here; the bytes are checked whole by `velm_clip_hold`.
 */
export function unwrapPayload(text, maxBytes = MAX_PAYLOAD_BYTES) {
  if (typeof text !== 'string' || !text || text.length > Math.ceil(maxBytes / 3) * 4 + 512) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== PAYLOAD_VERSION || parsed.kind !== 'velm-items') return null;
  if (typeof parsed.source !== 'string' || !parsed.source || !Number.isFinite(parsed.at)) return null;
  const bytes = fromBase64(parsed.board);
  if (!bytes || !bytes.length || bytes.length > maxBytes) return null;
  return { source: parsed.source, at: parsed.at, bytes };
}

/** Whether a message from another tab is a copy worth taking over `latest`. */
export function isNewer(message, latest) {
  if (!message || !Number.isFinite(message.at)) return false;
  if (!latest) return true;
  if (message.source === latest.source && message.at === latest.at) return false;
  return message.at >= latest.at;
}

/**
 * The *Arrange ▸* submenu's rows from the wasm's table and the selection's availability:
 * `'sep'` or `{ id, label, chord, reason }`, `reason` the desktop's sentence for a greyed row.
 * Lock and Unlock are offered as the desktop offers them here: both, each greyed with its
 * reason when it cannot run.
 */
export function submenuRows(menu, context) {
  const rows = [];
  for (const row of (menu && Array.isArray(menu.rows) ? menu.rows : [])) {
    if (!row) {
      if (rows.length && rows[rows.length - 1] !== 'sep') rows.push('sep');
      continue;
    }
    const reason = context && context.available && Object.hasOwn(context.available, row.id)
      ? context.available[row.id]
      : null;
    rows.push({ id: row.id, label: row.label, chord: row.chord || null, reason: reason || null });
  }
  while (rows.length && rows[rows.length - 1] === 'sep') rows.pop();
  return rows;
}

/** A server's refusal as a sentence: its own words when it gave some. */
export function refusalSentence(status, said, what) {
  const words = String(said || '').trim();
  if (words && words.length < 300 && !/^</.test(words)) {
    const sentence = words.charAt(0).toUpperCase() + words.slice(1);
    return `${what}: ${sentence}${/[.!?]$/.test(sentence) ? '' : '.'}`;
  }
  if (status === 401 || status === 403) return `${what}: this server did not accept the sign-in.`;
  if (status === 404 || status === 405) return `${what}: this server cannot copy boards. Update velmd on it.`;
  return `${what} (the server answered ${status}).`;
}

/**
 * Save as, against the server: duplicate the board, give the copy `name`, and answer
 * `{ id, title, renamed, why? }` — `renamed: false` with the server's reason when the copy was
 * made but kept the server's name for it. Throws with a sentence when no copy was made.
 *
 * `flush()` runs first and must answer `true` once every edit of this tab is on the server:
 * a copy taken before that would be missing the last thing the person did.
 */
export async function saveCopy({ fetch: fetchImpl, base, boardId, token = null, name, flush = null }) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('A board needs a name.');
  if ([...clean].length > MAX_NAME) throw new Error('That name is too long for a board.');
  if (flush && !(await flush())) {
    throw new Error('Your latest changes have not reached the server yet, so a copy would miss them. Try again in a moment.');
  }
  const headers = (type) => (token
    ? { 'content-type': type, authorization: `Bearer ${token}` }
    : { 'content-type': type });
  const route = (id, verb) => new URL(`api/v1/boards/${encodeURIComponent(id)}/${verb}`, base).href;
  const post = async (url, init) => {
    try {
      return await fetchImpl(url, { method: 'POST', cache: 'no-store', credentials: 'same-origin', ...init });
    } catch {
      throw new Error('Could not reach the server.');
    }
  };
  const text = async (response) => {
    try {
      return await response.text();
    } catch {
      return '';
    }
  };

  const copied = await post(route(boardId, 'duplicate'), { headers: headers('application/json'), body: '{}' });
  if (!copied.ok) throw new Error(refusalSentence(copied.status, await text(copied), 'Could not copy the board'));
  let made = null;
  try {
    made = await copied.json();
  } catch {
    made = null;
  }
  if (!made || typeof made.id !== 'string' || !made.id) {
    throw new Error('The server copied the board but did not say where the copy is. Look for it in the library.');
  }
  const title = typeof made.title === 'string' ? made.title : '';
  if (title === clean) return { id: made.id, title, renamed: true };

  const renamed = await post(route(made.id, 'rename'), { headers: headers('text/plain; charset=utf-8'), body: clean })
    .catch((error) => ({ ok: false, status: 0, error }));
  if (!renamed.ok) {
    const why = renamed.error
      ? renamed.error.message
      : refusalSentence(renamed.status, await text(renamed), `The copy is called “${title}”`);
    return { id: made.id, title, renamed: false, why };
  }
  let answer = null;
  try {
    answer = await renamed.json();
  } catch {
    answer = null;
  }
  return { id: made.id, title: answer && typeof answer.title === 'string' && answer.title ? answer.title : clean, renamed: true };
}

// ─────────────────────────────────────────────────────────────── the page

const STYLE_ID = 'velm-arrange-style';

// Structure only, and every value a token. The rows themselves wear `tools.js`'s classes.
const CSS = `
/* The submenu is one of tools.js's menus, placed against the row that opened it rather than
   fixed to the window: a child of the menu, so the menu's own outside-click and Escape close
   it too, and it moves with the menu. */
.velm-tools-menu.velm-arrange-sub { position: absolute; z-index: 1; min-width: 228px; animation: none; }
.velm-arrange-more { flex: none; margin-left: auto; padding-left: var(--velm-space-4); display: inline-flex; color: var(--velm-text-muted); }
.velm-arrange-more svg { display: block; width: var(--velm-icon-sm); height: var(--velm-icon-sm); transform: scaleX(-1); }
.velm-tools-row[aria-expanded='true'] { background: var(--velm-hover); }
.velm-tools-row[aria-expanded='true'] .velm-arrange-more { color: var(--velm-text); }
`;

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

function el(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

let mounted = null;

/**
 * Mount the arrange commands on an editable board. `mod` is the board's wasm module; the
 * options are `viewer.js`'s `mountArgs`. Answers `{ run, saveAs, share, unmount }`, or `null`
 * when the module is not one this file can drive.
 */
export function mountArrange(mod, { canvas = null, boardId = null, token = null, apiBase = null, blobBase = null, document: docOption } = {}) {
  if (!mod || typeof mod.velm_arrange !== 'function' || typeof mod.velm_arrange_menu !== 'function') return null;
  const doc = docOption || (canvas && canvas.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!win) return null;
  if (mounted) mounted.unmount();
  ensureStyle(doc);

  const state = {
    live: true,
    tab: `tab:${(win.crypto && typeof win.crypto.randomUUID === 'function')
      ? win.crypto.randomUUID()
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`}`,
    /** The copy every tab should paste: `{ source, at, bytes }`, this tab's or another's. */
    latest: null,
    /** `velm_clip_generation()` when this tab last shared its copy. */
    shared: null,
    /** The generation when a `copy` or `cut` event began, read again when it ends. */
    before: null,
    title: null,
    saving: false,
    pointer: { x: 0, y: 0, over: false },
  };
  const removers = [];
  const listen = (target, type, fn, options) => {
    target.addEventListener(type, fn, options);
    removers.push(() => target.removeEventListener(type, fn, options));
  };

  // ── talking to the module and the person ────────────────────────────────────

  /** A JSON-answering export, read whole; `null` when the module threw or answered nonsense. */
  const ask = (call) => {
    try {
      const raw = call();
      return typeof raw === 'string' ? JSON.parse(raw) : null;
    } catch (error) {
      console.error(error);
      return null;
    }
  };
  /** The same, asked again while a frame holds the board. */
  const askUntilFree = async (call, tries = 30) => {
    for (let attempt = 0; ; attempt += 1) {
      const answer = ask(call);
      if (!(answer && answer.ok === false && answer.error === 'busy') || attempt >= tries) return answer;
      await new Promise((resolve) => win.setTimeout(resolve, 16));
    }
  };
  /** The selection's view for the menus; asked a few times in a row if a frame holds it. */
  const context = () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const answer = ask(() => mod.velm_arrange_context());
      if (answer && answer.ok) return answer;
      if (!(answer && answer.error === 'busy')) return null;
    }
    return null;
  };
  let menuTable = null;
  const menuData = () => {
    if (!menuTable) menuTable = ask(() => mod.velm_arrange_menu());
    return menuTable;
  };
  /** The board's message line (`status.js` makes it a toast), as `tools.js` speaks. */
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

  // ── the commands ────────────────────────────────────────────────────────────

  const lock = (locked) => {
    if (typeof mod.style_selection !== 'function') return;
    let answer = '';
    try {
      answer = mod.style_selection(JSON.stringify({ locked }));
    } catch (error) {
      console.error(error);
      return;
    }
    if (typeof answer === 'string' && answer) say(answer, 'error');
  };

  const zoomToSelection = () => {
    if (typeof mod.velm_zoom_to_selection !== 'function') return false;
    try {
      return mod.velm_zoom_to_selection() === true;
    } catch (error) {
      console.error(error);
      return false;
    }
  };

  /**
   * Run one command by id. Answers the wasm's answer for an arrange verb. A greyed command
   * does nothing, as a greyed row and a chord for it do on the desktop.
   */
  const run = async (id) => {
    if (!state.live) return null;
    if (id === 'save_as') return saveAs();
    const ctx = context();
    const why = ctx && ctx.available ? ctx.available[id] : null;
    if (why) return { ok: false, disabled: why };
    if (id === 'zoom_to_selection') return { ok: zoomToSelection() };
    if (id === 'lock' || id === 'unlock') {
      lock(id === 'lock');
      return { ok: true };
    }
    const answer = await askUntilFree(() => mod.velm_arrange(id));
    if (!answer) {
      say('The board stopped answering.', 'error');
      return null;
    }
    if (answer.say) say(answer.say, answer.tone === 'error' ? 'error' : '');
    else if (answer.ok === false && answer.error && answer.error !== 'busy') say(answer.error, 'error');
    return answer;
  };

  // ── Save as… ────────────────────────────────────────────────────────────────

  /**
   * Wait until every edit is on the server: `history.js`'s `flushEdits` when it shipped, the
   * same loop otherwise (`push_now`, then `push_state` until it is `clean`).
   */
  const flush = async () => {
    try {
      const history = await import('./history.js');
      if (typeof history.flushEdits === 'function') return await history.flushEdits(mod, { win, limit: FLUSH_LIMIT_MS });
    } catch {
      /* not in this build: the loop below */
    }
    if (typeof mod.push_state !== 'function') return true;
    try {
      if (typeof mod.push_now === 'function') mod.push_now();
      const began = Date.now();
      for (;;) {
        const now = String(mod.push_state());
        if (now === 'clean' || now === 'off') return true;
        if (Date.now() - began > FLUSH_LIMIT_MS) return false;
        if (now === 'unsaved' && typeof mod.push_now === 'function') mod.push_now();
        await new Promise((resolve) => win.setTimeout(resolve, 100));
      }
    } catch (error) {
      console.error(error);
      return false;
    }
  };

  const apiRoot = async () => {
    try {
      const io = await import('./export.js');
      return io.resolveApiBase({ apiBase, blobBase }, win.location.href);
    } catch {
      return null;
    }
  };

  /** The board's title as the server has it, for the field; the bar's, or the id, otherwise. */
  const currentTitle = async (base) => {
    try {
      const response = await win.fetch(new URL('api/v1/boards', base).href, {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
      if (response.ok) {
        const boards = await response.json();
        const row = Array.isArray(boards) ? boards.find((board) => board && board.id === boardId) : null;
        if (row && typeof row.title === 'string' && row.title) return row.title;
      }
    } catch {
      /* the bar's name stands in */
    }
    return state.title || boardId || '';
  };

  const openCopy = async (made) => {
    let where = 'unanswered';
    try {
      const search = await import('./search.js');
      where = search.openBoardElsewhere(win, { id: made.id, title: made.title }, { token });
    } catch {
      const event = new win.CustomEvent('velm:open-board', { cancelable: true, detail: { id: made.id, title: made.title } });
      where = win.dispatchEvent(event) ? 'unanswered' : 'host';
    }
    return where;
  };

  async function saveAs() {
    if (!state.live || state.saving) return null;
    const base = boardId ? await apiRoot() : null;
    if (!base) {
      say(NO_FILE);
      return null;
    }
    let io;
    try {
      io = await import('./export.js');
    } catch {
      say('Save as is not available on this page.', 'error');
      return null;
    }
    state.saving = true;
    const title = await currentTitle(base);
    let busy = false;
    let field = null;
    let confirm = null;
    let cancel = null;
    let result = null;
    const hold = (on) => {
      busy = on;
      for (const node of [field, confirm, cancel]) if (node) node.disabled = on;
    };
    const dialog = io.openDialog(doc, {
      title: 'Save as',
      canClose: () => !busy,
      onClose: () => {
        state.saving = false;
      },
      onSubmit: async () => {
        if (busy) return;
        const name = field.value.trim();
        if (!name) {
          dialog.setError('A board needs a name.');
          field.focus();
          return;
        }
        hold(true);
        dialog.setError('');
        try {
          const made = await saveCopy({
            fetch: (url, init) => win.fetch(url, init),
            base,
            boardId,
            token,
            name,
            flush,
          });
          result = made;
          hold(false);
          dialog.close(true);
          const where = await openCopy(made);
          if (!made.renamed) say(made.why || `The copy is called “${made.title}”.`, 'error');
          else if (where === 'unanswered') say(`Saved a copy as “${made.title}”. Open it from the library.`);
        } catch (error) {
          hold(false);
          dialog.setError(error && error.message ? error.message : String(error));
          field.focus();
        }
      },
    });
    field = io.el(doc, 'input', 'velm-io-field');
    field.type = 'text';
    field.value = title;
    field.placeholder = 'Board name';
    field.maxLength = MAX_NAME;
    field.autocomplete = 'off';
    field.spellcheck = false;
    field.setAttribute('aria-label', 'Board name');
    field.dataset.velmArrange = 'save-as-name';
    dialog.body.append(field);
    cancel = io.makeButton(doc, 'Cancel', { onClick: () => dialog.close() });
    confirm = io.makeButton(doc, 'Save a copy', { kind: 'primary', type: 'submit' });
    dialog.actions.append(cancel, confirm);
    field.focus();
    field.select();
    await dialog.closed;
    return result;
  }

  // ── the selection menu: Arrange ▸ and Zoom to selection ────────────────────

  const rowNode = (label, { chord = null, reason = null, submenu = false } = {}) => {
    const node = el(doc, 'button', 'velm-tools-row');
    node.type = 'button';
    node.setAttribute('role', 'menuitem');
    const lead = el(doc, 'span', 'velm-tools-row-icon');
    lead.setAttribute('aria-hidden', 'true');
    const text = el(doc, 'span', 'velm-tools-row-label', label);
    node.append(lead, text);
    if (chord) node.append(el(doc, 'span', 'velm-tools-row-key', shortcutLabel(chord)));
    if (submenu) {
      node.setAttribute('aria-haspopup', 'menu');
      node.setAttribute('aria-expanded', 'false');
      const more = el(doc, 'span', 'velm-arrange-more');
      more.setAttribute('aria-hidden', 'true');
      more.innerHTML = svg(ICONS.back);
      node.append(more);
    }
    if (reason) {
      node.disabled = true;
      node.title = reason;
    }
    return node;
  };

  /**
   * `tools.js`'s hook: called with the menu it just built. The selection's menu becomes the
   * desktop's — `context_menu::rows`: …, *Arrange ▸*, the padlock, *Zoom to selection* — with
   * the inline front/back rows moved into *Arrange ▸* where the desktop keeps them.
   */
  const menuExtras = (menu, target, _model, { close } = {}) => {
    if (!state.live || target !== 'selection' || !menu) return;
    const table = menuData();
    if (!table || !Array.isArray(table.rows)) return;
    const ctx = context();
    const done = typeof close === 'function' ? close : () => {};

    const arrange = rowNode('Arrange', { submenu: true });
    arrange.dataset.row = 'arrange';
    const front = menu.querySelector('[data-row="front"]');
    const back = menu.querySelector('[data-row="back"]');
    if (front) front.replaceWith(arrange);
    else {
      const anchor = menu.querySelector('[data-row="delete"]');
      if (anchor) anchor.after(el(doc, 'span', 'velm-tools-sep'), arrange);
      else menu.append(arrange);
    }
    if (back) back.remove();

    const zoom = table.zoom || { id: 'zoom_to_selection', label: 'Zoom to selection', chord: 'Mod+Shift+2' };
    const zoomRow = rowNode(zoom.label, { chord: zoom.chord, reason: ctx && ctx.available ? ctx.available[zoom.id] : null });
    zoomRow.dataset.row = 'zoomToSelection';
    zoomRow.addEventListener('click', () => {
      done();
      void run(zoom.id);
    });
    const locks = menu.querySelectorAll('[data-row="lock"], [data-row="unlock"]');
    const after = locks.length ? locks[locks.length - 1] : arrange;
    after.after(el(doc, 'span', 'velm-tools-sep'), zoomRow);

    // The submenu.
    const sub = el(doc, 'div', 'velm-tools-menu velm-arrange-sub');
    sub.setAttribute('role', 'menu');
    sub.setAttribute('aria-label', 'Arrange');
    sub.hidden = true;
    for (const row of submenuRows(table, ctx)) {
      if (row === 'sep') {
        sub.append(el(doc, 'span', 'velm-tools-sep'));
        continue;
      }
      // No icons: the desktop's Arrange submenu draws none, Lock and Unlock included.
      const node = rowNode(row.label, { chord: row.chord, reason: row.reason });
      node.dataset.arrange = row.id;
      node.addEventListener('click', () => {
        done();
        void run(row.id);
      });
      sub.append(node);
    }
    menu.append(sub);

    const enabled = () => [...sub.querySelectorAll('.velm-tools-row')].filter((node) => !node.disabled);
    const place = () => {
      // Layout sizes and offsets, not client rectangles: the menu opens with a scale animation,
      // and a box measured during it is a few per cent small — enough to push the submenu's
      // last rows off the bottom of the window.
      const gap = 8;
      const first = sub.querySelector('.velm-tools-row');
      const padTop = first ? first.offsetTop : 0;
      const width = sub.offsetWidth;
      const height = sub.offsetHeight;
      // The submenu's first row level with the row that opened it, on the side with room —
      // the right, as the desktop opens it, unless the window ends first — and kept on screen.
      const fitsRight = menu.offsetLeft + menu.offsetWidth - 4 + width <= (win.innerWidth || 0) - gap;
      const left = fitsRight ? menu.offsetWidth - 4 : -width + 4;
      const lowest = (win.innerHeight || 0) - gap - height - menu.offsetTop;
      const top = Math.max(gap - menu.offsetTop, Math.min(arrange.offsetTop - padTop, lowest));
      sub.style.left = `${Math.round(left)}px`;
      sub.style.top = `${Math.round(top)}px`;
    };
    const open = (focusFirst = false) => {
      if (sub.hidden) {
        sub.hidden = false;
        arrange.setAttribute('aria-expanded', 'true');
        place();
      }
      if (focusFirst) {
        const first = enabled()[0];
        if (first) first.focus();
      }
    };
    const shut = (focusRow = false) => {
      if (!sub.hidden) {
        sub.hidden = true;
        arrange.setAttribute('aria-expanded', 'false');
      }
      if (focusRow) arrange.focus();
    };

    arrange.addEventListener('click', (event) => {
      if (sub.hidden) open(event.detail === 0);
      else shut();
    });
    arrange.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        open(true);
      }
    });
    // The pointer: over Arrange opens it, over any other row of the menu closes it — the
    // desktop's hover-to-open submenu — after a moment, so a hand on its way into the
    // submenu that clips the row below does not lose it. On the rows themselves, which
    // `tools.js` makes afresh with every menu, so nothing is left on the menu element.
    let closing = 0;
    const hold = () => {
      win.clearTimeout(closing);
      closing = 0;
    };
    arrange.addEventListener('pointerenter', () => {
      hold();
      open(false);
    });
    sub.addEventListener('pointerenter', hold);
    for (const row of menu.querySelectorAll('.velm-tools-row')) {
      if (row === arrange || sub.contains(row)) continue;
      row.addEventListener('pointerenter', () => {
        if (sub.hidden) return;
        hold();
        closing = win.setTimeout(() => shut(false), HOVER_CLOSE_MS);
      });
    }
    sub.addEventListener('keydown', (event) => {
      const rows = enabled();
      const at = rows.indexOf(doc.activeElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        if (!rows.length) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        rows[(at + step + rows.length) % rows.length].focus();
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        if (rows.length) rows[event.key === 'Home' ? 0 : rows.length - 1].focus();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        shut(true);
      }
    });
  };
  win.velmMenuExtras = menuExtras;
  removers.push(() => {
    if (win.velmMenuExtras === menuExtras) delete win.velmMenuExtras;
  });

  // ── the keys ────────────────────────────────────────────────────────────────

  const caretOpen = () => {
    try {
      return typeof mod.velm_caret_open === 'function' && mod.velm_caret_open() === true;
    } catch {
      return false;
    }
  };
  const menuOpen = () => Boolean(doc.querySelector('.velm-tools-menu:not([hidden]):not(.velm-arrange-sub)'));

  const onKey = (event) => {
    if (!state.live || event.defaultPrevented || event.repeat) return;
    const id = chordCommand(event);
    if (!id) return;
    if (dialogOwnsKeys(event) || menuOpen()) return;
    const target = event.target;
    if (isTypingTarget(target) && !isCaretField(target, caretOpen())) return;
    // Taken whether or not it runs, as the desktop takes a chord for a greyed command: ⌘[ and
    // ⌘] are the browser's Back and Forward, and ⌘G its Find next.
    event.preventDefault();
    // `run` reaches the module before its first `await`, so the command has run by the next
    // line — and a caret it settled has handed the keyboard back, as `tools.js` does after ⌘Z
    // mid-word, or the next tool letter would land in a field nobody is typing in.
    void run(id);
    if (isTypingTarget(target) && doc.activeElement === target && !caretOpen()) target.blur();
  };
  // The bubble phase, after `tools.js`'s and the caret's own listeners have had the key.
  listen(win, 'keydown', onKey);

  // ── the chrome: Board ▸ Save as…, and Zoom to selection in the zoom menu ────

  removers.push(addBoardAction({
    id: 'save-as',
    label: 'Save as…',
    hint: shortcutLabel('Mod+Shift+S'),
    // The desktop's Board menu: Save as… opens the group after Import from Miro… (12).
    order: 20,
    separator: true,
    run: () => {
      void saveAs();
    },
  }));
  removers.push(addZoomAction({
    id: 'zoom-selection',
    label: 'Zoom to selection',
    hint: shortcutLabel('Mod+Shift+2'),
    run: () => {
      void run('zoom_to_selection');
    },
    available: () => {
      const ctx = context();
      const why = ctx && ctx.available ? ctx.available.zoom_to_selection : null;
      return why || true;
    },
  }));

  const onTitle = (event) => {
    const title = event && event.detail && event.detail.title;
    if (typeof title === 'string' && title) state.title = title;
  };
  listen(win, 'velm:boardtitle', onTitle);

  // ── the palette (VP-VIEW's `commands.js`), when it is on the page ─────────

  import('./commands.js')
    .then((commands) => {
      if (!state.live || typeof commands.registerCommand !== 'function') return;
      for (const [name, id] of Object.entries(PALETTE_IDS)) {
        const remove = commands.registerCommand(name, {
          run: () => run(id),
          ...(OWN_CHORDS[id] ? { keys: [OWN_CHORDS[id]] } : {}),
          available: () => {
            if (id === 'save_as') return boardId ? true : NO_FILE;
            const ctx = context();
            const why = ctx && ctx.available ? ctx.available[id] : null;
            return why || true;
          },
        });
        if (typeof remove === 'function') removers.push(remove);
      }
    })
    .catch(() => {});

  // ── the clipboard between tabs ──────────────────────────────────────────────

  const generation = () => {
    try {
      return typeof mod.velm_clip_generation === 'function' ? mod.velm_clip_generation() : null;
    } catch {
      return null;
    }
  };
  const channel = typeof win.BroadcastChannel === 'function' ? new win.BroadcastChannel(CHANNEL) : null;
  const post = (message) => {
    if (!channel) return;
    try {
      channel.postMessage(message);
    } catch (error) {
      console.error(error);
    }
  };

  /** Hand this tab's copy to the others, once per copy. Answers the copy, or `null`. */
  const share = () => {
    if (!state.live) return null;
    const now = generation();
    if (now === null) return null;
    if (state.shared === null) {
      // The first look: whatever was copied before this file was mounted is not news.
      state.shared = now;
      return null;
    }
    if (now === state.shared) return state.latest && state.latest.source === state.tab ? state.latest : null;
    state.shared = now;
    let bytes = null;
    try {
      bytes = mod.velm_clip_payload();
    } catch (error) {
      console.error(error);
      return null;
    }
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_PAYLOAD_BYTES) return null;
    state.latest = { source: state.tab, at: Date.now(), bytes };
    post({ type: 'items', v: PAYLOAD_VERSION, source: state.tab, at: state.latest.at, bytes });
    return state.latest;
  };

  /**
   * Make another tab's copy this tab's clipboard, when it is newer than what this tab holds.
   * Answers whether this tab now holds it.
   */
  const take = (copy) => {
    if (!copy || copy.source === state.tab || typeof mod.velm_clip_hold !== 'function') return false;
    if (!isNewer(copy, state.latest)) {
      return Boolean(state.latest && state.latest.source === copy.source && state.latest.at === copy.at);
    }
    const answer = ask(() => mod.velm_clip_hold(copy.bytes));
    if (!answer || !answer.ok) {
      if (answer && answer.error) console.info(`velm arrange: another tab's copy was not taken: ${answer.error}`);
      return false;
    }
    state.latest = { source: copy.source, at: copy.at, bytes: copy.bytes };
    return true;
  };

  if (channel) {
    channel.onmessage = (event) => {
      const message = event && event.data;
      if (!state.live || !message || message.v !== PAYLOAD_VERSION || message.source === state.tab) return;
      if (message.type === 'items' && message.bytes instanceof Uint8Array && message.bytes.length <= MAX_PAYLOAD_BYTES) {
        take({ source: message.source, at: message.at, bytes: message.bytes });
      } else if (message.type === 'ask' && state.latest) {
        post({ type: 'items', v: PAYLOAD_VERSION, ...state.latest });
      }
    };
    removers.push(() => channel.close());
    // A tab opened after the copy: whoever holds it says so.
    post({ type: 'ask', v: PAYLOAD_VERSION, source: state.tab });
  }

  // Around a copy or a cut: the generation before (capture) and after (bubble, registered after
  // `pictures.js`'s listener, so it runs once the copy has been made).
  const beforeCopy = () => {
    state.before = generation();
  };
  const afterCopy = (event) => {
    const before = state.before;
    state.before = null;
    if (before === null || generation() === before) return;
    const copy = share();
    if (!copy || !event.clipboardData || copy.bytes.length > MAX_CLIPBOARD_BYTES) return;
    try {
      event.clipboardData.setData(ITEMS_TYPE, wrapPayload(copy));
    } catch (error) {
      console.error(error);
    }
  };
  listen(win, 'copy', beforeCopy, true);
  listen(win, 'cut', beforeCopy, true);
  listen(win, 'copy', afterCopy);
  listen(win, 'cut', afterCopy);

  // ⌘V with another tab's items on the clipboard: taken here, before `pictures.js`, which would
  // otherwise paste their words. This tab's own copy is left to `pictures.js`.
  const aim = () => {
    if (typeof mod.velm_note_paste_aim !== 'function') return;
    try {
      if (state.pointer.over) {
        mod.velm_note_paste_aim(state.pointer.x, state.pointer.y);
      } else if (canvas) {
        const rect = canvas.getBoundingClientRect();
        mod.velm_note_paste_aim(rect.left + rect.width / 2, rect.top + rect.height / 2);
      }
    } catch (error) {
      console.error(error);
    }
  };
  const onPaste = (event) => {
    if (!state.live || event.defaultPrevented || isTypingTarget(event.target)) return;
    const data = event.clipboardData;
    if (!data || typeof data.getData !== 'function') return;
    const copy = unwrapPayload(data.getData(ITEMS_TYPE));
    if (!copy || copy.source === state.tab) return;
    // The latest copy made in any tab wins, as on the desktop, whose clipboard is one: the
    // clipboard's when it is newer than what this tab holds, otherwise the one already held.
    // A payload refused whole is left to `pictures.js`, which pastes its words.
    if (isNewer(copy, state.latest) && !take(copy)) return;
    event.preventDefault();
    aim();
    let placed = 0;
    try {
      placed = Number(typeof mod.paste === 'function' ? mod.paste() : mod.velm_paste());
    } catch (error) {
      console.error(error);
    }
    if (!(placed > 0)) say('Nothing was pasted: this board could not take those items.', 'error');
  };
  listen(win, 'paste', onPaste, true);

  if (canvas) {
    listen(canvas, 'pointermove', (event) => {
      state.pointer.x = event.clientX;
      state.pointer.y = event.clientY;
      state.pointer.over = true;
    });
    listen(canvas, 'pointerleave', () => {
      state.pointer.over = false;
    });
  }
  share();
  const poll = win.setInterval(share, POLL_MS);
  removers.push(() => win.clearInterval(poll));
  // Leaving the tab: what was copied a moment ago is offered before the person reaches another.
  listen(win, 'blur', share);
  listen(doc, 'visibilitychange', share);

  const handle = {
    run,
    saveAs,
    share,
    get tab() {
      return state.tab;
    },
    unmount() {
      if (!state.live) return;
      state.live = false;
      for (const remove of removers.splice(0).reverse()) {
        try {
          remove();
        } catch (error) {
          console.error(error);
        }
      }
      if (mounted === handle) mounted = null;
    },
  };
  mounted = handle;
  return handle;
}
