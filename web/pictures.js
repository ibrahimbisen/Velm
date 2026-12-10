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
export const NOT_PASTED = 'Nothing was pasted: this board cannot take an edit right now.';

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

  const state = { live: true, timer: 0, busy: false };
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
        aimForKeyboard();
        // Taken only when something was made. `velm_paste_text` answers how many items it
        // placed, and 0 when the board cannot take an edit (QA-6): then the event is left to
        // whoever else may want it, and the person is told rather than left guessing.
        if (Number(mod[paste](text)) > 0) event.preventDefault();
        else say(NOT_PASTED);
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
  const onDrop = (event) => {
    if (!state.live) return;
    const picture = pictureIn(event.dataTransfer);
    if (!picture) {
      // A link dragged in from a browser's address bar or a page: the same card a pasted
      // address makes, under the pointer.
      const link = droppedLink(event.dataTransfer);
      const paste = bound(mod, 'paste_text');
      if (link && paste) {
        // `preventDefault` here whatever the answer: a link drop the page does not take is
        // one the browser follows, away from the board.
        event.preventDefault();
        const aim = bound(mod, 'note_paste_aim');
        if (aim) mod[aim](event.clientX, event.clientY);
        if (!(Number(mod[paste](link)) > 0)) say(NOT_PASTED);
      }
      return;
    }
    event.preventDefault();
    // Where it lands. The same door `tools.js` uses for a right-click paste, so a dropped
    // picture arrives under the pointer rather than in the middle of the screen.
    const aim = bound(mod, 'note_paste_aim');
    if (aim) mod[aim](event.clientX, event.clientY);
    void take(picture);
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
