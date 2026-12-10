// Putting a picture on the board from a browser tab.
//
// Two ways in, one path afterwards:
//
//   a paste event's file  ─┐
//                          ├─→ hash → upload → place
//   the Image tool's picker┘
//
// `crates/vellum-web/src/pictures.rs` is the other half and its header carries the argument
// for the split. The short version: the page owns the *address* — `index.html` builds
// `blobBase` and `blobSuffix` once, and `blobSuffix` is where a token lives — and the wasm
// side owns the *document*. Handing the address into wasm so it could build the same string
// a second time is how two derivations drift apart.
//
// # ⚠ The order is hash, upload, place — and place is last
//
// An item naming a hash the server has not got is the exact defect `crates/velmd/src/blobs.rs`
// was written to end: the browser draws nothing where the picture is, for ever, because no
// later render can fetch bytes that were never sent. It is also the bug this session was
// asked to fix on the Mac side. So a failed upload leaves the board as it was, and the
// person is told why.
//
// # ⚠ Why a `paste` event and not `navigator.clipboard.read()`
//
// `clip.js`'s Rust half states the decision this appears to break: *"this module never
// touches `navigator.clipboard`, in either direction"*, because reading it needs a permission
// the user did not ask for and the answer is a promise a synchronous export cannot await.
//
// A **paste event** is neither. `event.clipboardData` is already resolved when the handler
// runs, it needs no permission in any browser, and it only exists because the person just
// pressed ⌘V — which is consent, expressed the way the platform expresses it. Nothing here
// reads the clipboard at a moment the user did not choose, so the decision stands and this
// is the door it left open.
//
// # ⚠ Where this does *not* mount
//
// A board opened from a static `./board.bin` has `blobBase === './blobs/'` — a directory of
// files, with no route behind it. There is nowhere to upload to, so the feature declines to
// mount at all rather than offering a picker that fails at the last step. `index.html` gates
// on the same thing it gates the toolbar on.

/// The largest picture the server will take, from `crates/velmd/src/blobs.rs`.
///
/// ⚠ Checked here as well as there, and the reason is what the failure looks like otherwise:
/// the route refuses from the `Content-Length` before it reads a byte, so a 90 MB drop would
/// spend the whole upload and then report a number. Refusing locally costs nothing and can
/// say the size.
const MAX_PICTURE_BYTES = 64 * 1024 * 1024;

/// How long a message stays up.
const MESSAGE_MS = 4_000;
/** What a paste or a dropped link that made nothing says (`velm_paste_text` answered 0). */
export const NOT_PASTED = 'Nothing was pasted: the board could not take it.';
/** What a dropped file that is not a picture says. Dropped and not taken, a page opens it. */
export const NOT_A_PICTURE_DROP = 'Only pictures and web addresses can be dropped on a board.';
/** How many pastes and drops a board keeps while it opens (`holdInput`). */
const HELD_LIMIT = 20;
/** What is said when something held while the board opened could not go on it. */
export const HELD_NOT_TAKEN = 'Something you pasted while the board was opening could not be added.';
/** What is said when more was pasted while the board opened than it keeps. */
export const HELD_OVERFLOW = `Only the first ${HELD_LIMIT} pastes made while the board was opening were kept.`;

const STYLE_ID = 'velm-pictures-style';

const CSS = `
.velm-pictures-note {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  /* status.js's toast, to the pixel: one message surface, wherever the words come from. */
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
  animation: velm-pictures-in var(--velm-duration) var(--velm-ease-out);
  /* The board runs underneath it — tools.js's rule, and this one takes nothing back
     because there is nothing here to press. */
  pointer-events: none;
  -webkit-user-select: none;
  user-select: none;
}
@keyframes velm-pictures-in { from { opacity: 0; translate: 0 6px; } }
.velm-pictures-note[hidden] { display: none; }
/* ⚠ Off-screen and not display:none. A file input that is not rendered cannot be opened by
   click() in Safari, which is the one browser this client exists for. */
.velm-pictures-file {
  position: fixed;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
  left: -9999px;
  top: 0;
}
`;

/// The surfaces currently on the page, so a second `mountPictures` can take the first down.
///
/// Idempotent for `chrome.js`'s reason and with its stakes: this installs a window `paste`
/// listener, so a second mount without this leaves the first one uploading as well and one
/// ⌘V puts the picture on the board twice.
let mounted = null;

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.append(style);
}

/// The name each verb is exported under, in the order they are tried.
///
/// `tools.js`'s table and its reason: the two halves of this feature were written together
/// and could still disagree about a prefix, and guessing produces a build where the control
/// is drawn and the function behind it exists.
const EXPORTS = {
  picture_hash: ['velm_picture_hash', 'picture_hash'],
  place_picture: ['velm_place_picture', 'place_picture'],
  note_paste_aim: ['velm_note_paste_aim', 'note_paste_aim'],
  // VF2's `place_pasted_text`, exported as `velm_paste_text`.
  paste_text: ['velm_paste_text', 'paste_text'],
  // The board's own clipboard (`clip.rs`), for ⌘C / ⌘X / ⌘V.
  copy: ['velm_copy_selection', 'copy_selection'],
  cut: ['velm_cut_selection', 'cut_selection'],
  paste_own: ['velm_paste', 'paste'],
  selection_count: ['velm_selection_count', 'selection_count'],
  selection_text: ['velm_selection_text', 'selection_text'],
};

/**
 * The type a copy from a board writes beside its words: this page's own marker, so a paste can
 * tell "the items this tab just copied" from words that merely look like them. Items live in
 * the tab's own clipboard (`clip.rs`), which only this page load can paste.
 */
export const CLIP_TYPE = 'application/x-velm';

/** A marker no other page load will produce. */
export function clipMarker(crypto = globalThis.crypto) {
  if (crypto && typeof crypto.randomUUID === 'function') return `velm:${crypto.randomUUID()}`;
  return `velm:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
}

/** Whether a key or clipboard event is for a field being typed in, which handles its own. */
export function isTypingTarget(target) {
  const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target && target.isContentEditable);
}

/** The name this module actually exports for a verb, or `null`. */
function bound(mod, name) {
  for (const candidate of EXPORTS[name] || [name]) {
    if (typeof mod[candidate] === 'function') return candidate;
  }
  return null;
}

/**
 * The first image in a paste or a drop, or `null`.
 *
 * ⚠ **`files` first and `items` second, because Safari fills only one of them.** A screenshot
 * pasted on macOS arrives as a `File` in `clipboardData.files`; some builds put it only in
 * `items` with `kind === 'file'`. Reading both is two lines and is the difference between
 * "pasting a picture works" and "pasting a picture works on my machine".
 */
function pictureIn(data) {
  if (!data) return null;
  const files = data.files;
  if (files) {
    for (const file of files) {
      if (file && typeof file.type === 'string' && file.type.startsWith('image/')) return file;
    }
  }
  const items = data.items;
  if (items) {
    for (const item of items) {
      if (item && item.kind === 'file' && typeof item.type === 'string'
        && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) return file;
      }
    }
  }
  return null;
}

/** Every file in a paste or a drop: `files` first and `items` second, as `pictureIn` reads. */
function filesIn(data) {
  const found = [];
  if (!data) return found;
  if (data.files) {
    for (const file of data.files) if (file) found.push(file);
  }
  if (!found.length && data.items) {
    for (const item of data.items) {
      if (item && item.kind === 'file') {
        const file = item.getAsFile();
        if (file) found.push(file);
      }
    }
  }
  return found;
}

/** Whether a drop carries a file at all (its `types` say so even where its files are hidden). */
function hasFiles(data) {
  if (!data) return false;
  return filesIn(data).length > 0 || Array.from(data.types || []).includes('Files');
}

/**
 * What a paste carries, read while it still can be — `clipboardData` is empty once the event
 * is over — or `null` for a paste with nothing in it (no words that are not blank, no file).
 * Every string type is kept, not only `text/plain`: a Miro copy is `text/html`, and the one
 * that takes it (`import.js`) has to find it when the paste comes back.
 */
function clipboardRecord(data) {
  if (!data) return null;
  const strings = [];
  let words = false;
  for (const type of Array.from(data.types || [])) {
    if (type === 'Files') continue;
    let value = '';
    try {
      value = data.getData(type);
    } catch {
      value = '';
    }
    if (typeof value !== 'string' || !value) continue;
    strings.push([type, value]);
    if (value.trim()) words = true;
  }
  const files = filesIn(data);
  return words || files.length ? { strings, files } : null;
}

/**
 * A held paste, dispatched again as the paste it was, at the document. Answers whether a
 * listener took it (`preventDefault`). An engine that will not carry data on an event it did
 * not make answers `false`, which is said, never handed on empty. WebKit and Chromium carry
 * it: both e2e harnesses paste this way.
 */
function replayPaste(win, { strings, files }) {
  const transfer = new win.DataTransfer();
  for (const [type, value] of strings) transfer.setData(type, value);
  for (const file of files) transfer.items.add(file);
  const event = new win.ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
  if (!event.clipboardData) return false;
  win.document.dispatchEvent(event);
  return event.defaultPrevented;
}

/**
 * Holds what is pasted or dropped on a board before the board can take it, and hands it back
 * once it can (QA-6).
 *
 * A board tab draws before its editing interface is mounted: `viewer.js` loads `pictures.js`,
 * `tools.js` (whose `set_editing(true)` turns editing on) and later `import.js` (Miro pastes)
 * only once the board is up. A paste in that gap found no listener, or a board that answered
 * "not editable", and was gone without a word; a file dropped then was opened by the browser in
 * place of the board. `viewer.js` installs this at the start of boot:
 *
 * - a paste outside a field, or a drop, is **claimed** — `preventDefault`, and
 *   `stopImmediatePropagation` in the capture phase at the window, so a listener mounted since
 *   does not also act on it — and **kept**, in order (at most 20; more is said, not kept);
 * - `release({ drop, idle })`, once everything that takes a paste is mounted: the listeners go
 *   and each input comes back in order — a paste as the same paste event again, so every
 *   listener takes it as if it had just happened; a drop to `drop(record)`. Each waits for
 *   `idle()`, because pictures.js sends one picture at a time and refuses a second. Whatever
 *   nothing took is said;
 * - `refuse(message)`, when the board cannot take input: anything held is not added and
 *   `message` says so — then and for every later paste or drop, which is refused the same way
 *   rather than left to the browser. `refuse(null)`, for a board that did not open (its failure
 *   is on screen): the listeners just go.
 *
 * The first of `release` and `refuse` decides; later calls do nothing. `say(message)` is how
 * this module speaks; `viewer.js` hands the page's status line.
 */
export function holdInput(win, { say = () => {}, limit = HELD_LIMIT } = {}) {
  const held = [];
  let over = 0;
  /** `holding` → `released` | `refusing` | `off`. */
  let mode = 'holding';
  let refusal = null;

  const claim = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const keep = (record) => {
    if (held.length < limit) held.push(record);
    else over += 1;
  };
  const onPaste = (event) => {
    if (event.defaultPrevented || isTypingTarget(event.target)) return;
    const record = clipboardRecord(event.clipboardData);
    if (!record) return;
    claim(event);
    if (mode === 'refusing') say(refusal);
    else keep({ kind: 'paste', ...record });
  };
  const onDragOver = (event) => {
    if (!event.dataTransfer) return;
    // ⚠ Prevented, or `drop` never fires and the browser opens the file in place of the board.
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDrop = (event) => {
    if (!event.dataTransfer) return;
    claim(event);
    if (mode === 'refusing') {
      say(refusal);
      return;
    }
    const picture = pictureIn(event.dataTransfer);
    const link = picture ? null : droppedLink(event.dataTransfer);
    if (picture || link) keep({ kind: 'drop', picture, link, x: event.clientX, y: event.clientY });
    else if (hasFiles(event.dataTransfer)) say(NOT_A_PICTURE_DROP);
  };
  win.addEventListener('paste', onPaste, true);
  win.addEventListener('dragover', onDragOver, true);
  win.addEventListener('drop', onDrop, true);
  const stop = () => {
    win.removeEventListener('paste', onPaste, true);
    win.removeEventListener('dragover', onDragOver, true);
    win.removeEventListener('drop', onDrop, true);
  };

  return {
    /** How many inputs are waiting. */
    get size() {
      return held.length;
    },
    /** `holding`, `released`, `refusing` or `off`. */
    get mode() {
      return mode;
    },
    async release({ drop = () => false, idle = () => Promise.resolve() } = {}) {
      if (mode !== 'holding') return;
      mode = 'released';
      stop();
      const waiting = held.splice(0);
      const extra = over;
      over = 0;
      let missed = 0;
      for (const item of waiting) {
        await idle();
        let taken = false;
        try {
          taken = item.kind === 'paste' ? replayPaste(win, item) : Boolean(drop(item));
        } catch (error) {
          console.warn('velm: a held paste could not be handed back', error);
        }
        if (!taken) missed += 1;
      }
      const said = [missed ? HELD_NOT_TAKEN : '', extra ? HELD_OVERFLOW : ''].filter(Boolean).join(' ');
      if (said) say(said);
    },
    refuse(message = null) {
      if (mode !== 'holding') return;
      const lost = held.length + over;
      held.length = 0;
      over = 0;
      if (message) {
        mode = 'refusing';
        refusal = message;
        if (lost) say(message);
        return;
      }
      mode = 'off';
      stop();
      if (lost) console.warn(`velm: ${lost} paste(s) or drop(s) made while the board was opening were not added: it did not open.`);
    },
  };
}

/**
 * A picture's own pixel size, or `null` when it will not decode.
 *
 * The bitmap is closed explicitly rather than left to the collector — `images.rs` states the
 * same rule for the same reason: a decoded bitmap holds pixels outside the heap, and a
 * screenshot off a 5K display is 59 MB of them.
 */
async function sizeOf(win, blob) {
  if (typeof win.createImageBitmap !== 'function') return null;
  try {
    const bitmap = await win.createImageBitmap(blob);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size.width > 0 && size.height > 0 ? size : null;
  } catch {
    return null;
  }
}

/**
 * Mounts the picture path: a window `paste` listener and a file picker for the Image tool.
 *
 * `blobBase` and `blobSuffix` are the two halves `index.html` already built for the viewer —
 * a blob's URL is `blobBase + hash + blobSuffix`. They are used **verbatim**; see the header.
 *
 * Returns `{ pick, take, note, unmount }`, or `null` when the module cannot place a picture
 * or there is nowhere to upload to. A `null` here is what tells `index.html` to leave the
 * Image tool saying what it has always said rather than offering a picker that cannot finish.
 */
export function mountPictures(mod, { canvas, blobBase, blobSuffix = '', document: docOption } = {}) {
  if (!mod || !canvas) return null;
  const doc = docOption || canvas.ownerDocument;
  if (!doc) return null;
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!win) return null;

  const hashFn = bound(mod, 'picture_hash');
  const placeFn = bound(mod, 'place_picture');
  if (!hashFn || !placeFn) return null;
  // A route, not a directory. See the header: a static board has nowhere to put bytes.
  if (!isUploadRoute(blobBase)) return null;

  if (mounted) mounted.unmount();
  ensureStyle(doc);

  const note = doc.createElement('div');
  note.className = 'velm-pictures-note';
  note.setAttribute('role', 'status');
  note.hidden = true;

  // ⚠ `accept` narrows the picker and does not enforce anything — a person can still choose
  // "All files" in the system dialog. `take` checks the type itself, which is the check that
  // counts.
  const file = doc.createElement('input');
  file.className = 'velm-pictures-file';
  file.type = 'file';
  file.accept = 'image/*';

  // `idle` settles when no picture is being sent: what `holdInput`'s release waits on between
  // two held pictures, since a second `take` while one is sending is refused.
  const state = { live: true, timer: 0, busy: false, idle: Promise.resolve() };
  const marker = clipMarker(win.crypto);

  // Where a keyboard paste lands: under the pointer while it is over the board — the desktop's
  // `PasteAim::Pointer` — and in the middle of the board otherwise. Said on every paste, so an
  // aim left over from a context menu long ago is never the one used.
  const pointer = { x: 0, y: 0, over: false };
  const onPointerMove = (event) => {
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.over = true;
  };
  const onPointerLeave = () => {
    pointer.over = false;
  };
  const aimForKeyboard = () => {
    const aim = bound(mod, 'note_paste_aim');
    if (!aim) return;
    if (pointer.over) {
      mod[aim](pointer.x, pointer.y);
      return;
    }
    const rect = canvas.getBoundingClientRect();
    mod[aim](rect.left + rect.width / 2, rect.top + rect.height / 2);
  };

  const say = (text) => {
    if (!state.live) return;
    // `textContent`, never `innerHTML`: this shows a filename and a server's own sentence,
    // and both are strings somebody else wrote. `find.js` states the rule.
    note.textContent = text;
    note.hidden = !text;
    win.clearTimeout(state.timer);
    if (text) state.timer = win.setTimeout(() => { note.hidden = true; }, MESSAGE_MS);
  };

  /**
   * Hash, upload, place. The one path both doors lead to.
   *
   * ⚠ **One at a time.** `state.busy` is not politeness: two 20 MB uploads racing on a phone
   * is where this feature would be blamed for the tab dying, and the second ⌘V of a
   * double-press is the common way to start one.
   */
  const take = async (picture) => {
    if (!state.live || !picture) return false;
    if (typeof picture.type !== 'string' || !picture.type.startsWith('image/')) {
      say('That is not a picture.');
      return false;
    }
    if (state.busy) {
      say('Still sending the last picture.');
      return false;
    }
    if (picture.size > MAX_PICTURE_BYTES) {
      const mb = Math.round(picture.size / (1024 * 1024));
      say(`That picture is ${mb} MB. The limit is 64 MB.`);
      return false;
    }

    state.busy = true;
    let settled;
    state.idle = new Promise((resolve) => {
      settled = resolve;
    });
    try {
      say('Sending the picture…');
      const bytes = new Uint8Array(await picture.arrayBuffer());
      if (!bytes.length) {
        say('That picture is empty.');
        return false;
      }
      // The name the server will check the bytes against. See `pictures.rs`: the client names
      // it so a body corrupted in transit is a 400 rather than permanent orphaned disk.
      const hash = mod[hashFn](bytes);
      if (typeof hash !== 'string' || hash.length !== 64) {
        say('Could not name that picture.');
        return false;
      }

      // Measured before the upload so a picture that will not decode is refused before it
      // costs bandwidth — and so the item, when it is written, is the shape the picture is.
      const size = await sizeOf(win, picture);

      const response = await win.fetch(`${blobBase}${hash}${blobSuffix}`, {
        method: 'POST',
        // ⚠ Required by the route, and a cross-site request forgery defence rather than a
        // formality — `blobs.rs` argues it at length. A plain HTML form cannot send this
        // type, so a forged upload cannot be built out of markup.
        headers: { 'content-type': 'application/octet-stream' },
        // The session cookie is `SameSite=Strict` and this is same-origin, so it travels; a
        // token board carries its token in `blobSuffix` instead. Named rather than left to
        // the default, because the default is what a later same-origin change would silently
        // alter.
        credentials: 'same-origin',
        body: bytes,
      });
      // 409 is the server saying it already has these bytes, which is content addressing
      // working rather than a refusal — `pictures.rs` reads it the same way.
      if (!response.ok && response.status !== 409) {
        say(uploadFailure(response.status));
        return false;
      }

      const placed = mod[placeFn](hash, size ? size.width : 0, size ? size.height : 0);
      if (placed === false) {
        say('The picture was sent but could not be placed on this board.');
        return false;
      }
      say('Picture added.');
      return true;
    } catch (error) {
      // ⚠ Guarded whole. `panic = "abort"` poisons a wasm module, so once one export throws
      // every export throws — and this is the moment the page is least able to say so.
      // `find.js` records the same trap on its search.
      say(`Could not add that picture: ${error && error.message ? error.message : error}`);
      return false;
    } finally {
      state.busy = false;
      settled();
    }
  };

  /**
   * ⌘V with a picture on the clipboard.
   *
   * ⚠ **It stands down for a field.** `tools.js` puts an off-screen `textarea` under the
   * on-canvas caret and gives it its own `paste` listener; that event bubbles to the window,
   * and answering it here as well would drop a picture on the board every time somebody
   * pasted a word into a sticky. The same test covers the find field and any input a later
   * surface adds.
   */
  /**
   * ⌘C / ⌘X on the board: the selected items go to the tab's own clipboard and their words to
   * the system's, with this page's marker beside them. Nothing selected — or a field being
   * typed in, the caret's included — leaves the event to the page.
   */
  const onCopyOrCut = (event) => {
    if (!state.live || event.defaultPrevented || isTypingTarget(event.target)) return;
    const count = bound(mod, 'selection_count');
    const verb = bound(mod, event.type === 'cut' ? 'cut' : 'copy');
    if (!count || !verb || !(mod[count]() > 0)) return;
    // Read before the cut takes the items away.
    const text = bound(mod, 'selection_text');
    const words = text ? mod[text]() : '';
    mod[verb]();
    event.preventDefault();
    if (event.clipboardData) {
      if (words) event.clipboardData.setData('text/plain', words);
      event.clipboardData.setData(CLIP_TYPE, marker);
    }
  };

  const onPaste = (event) => {
    if (!state.live || event.defaultPrevented) return;
    if (isTypingTarget(event.target)) return;
    // This tab's own copy: the items themselves, not their words.
    const own = bound(mod, 'paste_own');
    if (own && event.clipboardData && event.clipboardData.getData(CLIP_TYPE) === marker) {
      event.preventDefault();
      aimForKeyboard();
      mod[own]();
      return;
    }
    const picture = pictureIn(event.clipboardData);
    if (!picture) {
      // Words, not a picture: the desktop's `place_pasted_text` — a lone address becomes a
      // link card, a short line a sticky, anything longer a text item, landing at the paste
      // aim and selected as one undo step. Only when the build has the export, and only for
      // text that is not blank: an empty paste is not a request for an empty sticky.
      const text = event.clipboardData ? event.clipboardData.getData('text/plain') : '';
      const paste = bound(mod, 'paste_text');
      if (text && text.trim() && paste) {
        event.preventDefault();
        aimForKeyboard();
        // `velm_paste_text` answers how many items it placed. 0 is a board that could not take
        // the edit, which is said rather than left for the person to guess (QA-6).
        if (!(Number(mod[paste](text)) > 0)) say(NOT_PASTED);
      }
      return;
    }
    // Claimed only once there is a picture in it, so a paste carrying text still reaches
    // `velm_paste` and this tab's own clipboard.
    event.preventDefault();
    aimForKeyboard();
    void take(picture);
  };

  /**
   * Dropping a picture on the board.
   *
   * ⚠ **`dragover` must be prevented or `drop` never fires**, and the browser navigates to
   * the file instead — which on a board that is live-synced means leaving the page. That is
   * why there are two listeners here for one gesture.
   */
  const onDragOver = (event) => {
    if (!state.live) return;
    if (!event.dataTransfer) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  /**
   * A dropped picture, or a link dragged in from a browser's address bar or a page (the same
   * card a pasted address makes), placed under the point it was dropped at. Answers whether it
   * was the board's to take. The `drop` listener's, and `holdInput`'s for a drop made while the
   * board was opening.
   */
  const placeDrop = ({ picture, link, x, y }) => {
    if (!state.live) return false;
    // Where it lands. The same door `tools.js` uses for a right-click paste, so a drop arrives
    // under the pointer rather than in the middle of the screen.
    const aim = bound(mod, 'note_paste_aim');
    if (picture) {
      if (aim) mod[aim](x, y);
      void take(picture);
      return true;
    }
    const paste = bound(mod, 'paste_text');
    if (!link || !paste) return false;
    if (aim) mod[aim](x, y);
    if (!(Number(mod[paste](link)) > 0)) say(NOT_PASTED);
    return true;
  };
  const onDrop = (event) => {
    if (!state.live || !event.dataTransfer) return;
    const picture = pictureIn(event.dataTransfer);
    const link = picture ? null : droppedLink(event.dataTransfer);
    // ⚠ Prevented whenever it is taken, and for any file that is not: a drop the page leaves
    // alone is one the browser follows — a link opened, a file shown in place of the board.
    if (placeDrop({ picture, link, x: event.clientX, y: event.clientY })) {
      event.preventDefault();
    } else if (hasFiles(event.dataTransfer)) {
      event.preventDefault();
      say(NOT_A_PICTURE_DROP);
    }
  };

  const onPicked = () => {
    const chosen = file.files && file.files[0];
    // Cleared so choosing the same file twice in a row fires `change` the second time.
    file.value = '';
    if (chosen) void take(chosen);
  };

  win.addEventListener('paste', onPaste);
  win.addEventListener('copy', onCopyOrCut);
  win.addEventListener('cut', onCopyOrCut);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerleave', onPointerLeave);
  win.addEventListener('dragover', onDragOver);
  win.addEventListener('drop', onDrop);
  file.addEventListener('change', onPicked);

  canvas.insertAdjacentElement('afterend', note);
  doc.body.append(file);

  const session = {
    /** Open the system file dialog. What the Image tool runs. */
    pick() {
      if (!state.live) return;
      file.click();
    },
    /** Take one `File` or `Blob` straight through. For a fixture. */
    take,
    /** A drop held while the board opened (`holdInput`): `{ picture, link, x, y }`. */
    placeDrop,
    /** Settles once no picture is being sent. */
    idle: () => state.idle,
    /** The last message shown, for a fixture. */
    note: () => (note.hidden ? '' : note.textContent),
    unmount() {
      if (!state.live) return;
      state.live = false;
      win.clearTimeout(state.timer);
      win.removeEventListener('paste', onPaste);
      win.removeEventListener('copy', onCopyOrCut);
      win.removeEventListener('cut', onCopyOrCut);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      win.removeEventListener('dragover', onDragOver);
      win.removeEventListener('drop', onDrop);
      file.removeEventListener('change', onPicked);
      note.remove();
      file.remove();
      if (mounted === session) mounted = null;
    },
  };
  mounted = session;
  return session;
}

/**
 * Whether `blobBase` is an upload route — `velmd`'s `/api/v1/blobs/` — rather than a directory.
 *
 * Relative (`/api/v1/blobs/`, the page and the server on one origin) or absolute
 * (`http://127.0.0.1:<port>/api/v1/blobs/`, inside a host application, where the page is on the
 * host's origin and the API is not). `./blobs/` beside a static `board.bin` is neither, and a
 * board with nowhere to put bytes mounts no picker.
 */
export function isUploadRoute(blobBase) {
  if (typeof blobBase !== 'string') return false;
  if (blobBase.startsWith('/api/')) return true;
  try {
    const url = new URL(blobBase);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.pathname.includes('/api/v1/blobs/');
  } catch {
    return false;
  }
}

/**
 * The address a drop carries, if it carries exactly one web address and no picture.
 *
 * `text/uri-list` is one URI per line with `#` comments; only an http(s) one is taken, because
 * a `file:` or `javascript:` URI out of a drag is not something to put on a board.
 */
export function droppedLink(transfer) {
  if (!transfer || typeof transfer.getData !== 'function') return null;
  let list = '';
  try {
    list = transfer.getData('text/uri-list') || '';
  } catch {
    return null;
  }
  const first = list
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#'));
  if (!first) return null;
  try {
    const url = new URL(first);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** What a refused upload is called, in a sentence rather than a number. */
function uploadFailure(status) {
  if (status === 401 || status === 403) return 'Sign in again to add a picture.';
  if (status === 413) return 'That picture is too large for this server.';
  if (status === 400) return 'The server did not accept that picture.';
  return `The server refused that picture (HTTP ${status}).`;
}
