// One board: the boot of `index.html`.
//
// Moved out of an inline `<script type="module">` so the page can carry a Content-Security-
// Policy with `script-src 'self'` — the host application's rule, because a page inside it runs
// with every right the host's renderer has. Behaviour is the inline script's, plus the host:
//
//   standalone   `index.html?board=<id>[&token=…]` — same-origin API, as it always was;
//                no `board` and a server behind the page → the library at `boards.html`;
//                no server at all → the static `./board.bin` beside the page (development).
//   in a host    `index.html?embed=1&tab=1&board=<id>` — framed by the Velm shell
//                (`boards.html`, `shell.js`), which hands this page the token, the API base
//                and the theme by `postMessage` (`embed.js`, `docs/embed/protocol.md`).
//                Framed by anything else, it forwards itself to the shell first.

import init, * as velm from './vellum_web.js';
import {
  MAX_SAVE_BYTES,
  applyTheme,
  cleanFileName,
  cleanMimeType,
  connectToHost,
  installAuthorizedFetch,
  installBoardHandoff,
  installLinkHandoff,
  isFramed,
  parseClock,
  parseLocale,
  localeFor,
  parseTheme,
  readOptions,
  sanitizeColors,
  sanitizeFont,
  systemTheme,
} from './embed.js';
// Static, not loaded with the editing interface: the hold has to be listening from the first
// moment of boot (QA-6), long before the board knows whether it can be edited.
import { holdInput } from './pictures.js';

const BOOT_POLL_MS = 50;
/** A boot that has not finished in a minute is not going to. */
const BOOT_LIMIT_MS = 60000;
const STATE_POLL_MS = 1000;
/** How long `velm:flush` waits for the server before it answers `unsaved: true`. */
const FLUSH_LIMIT_MS = 5500;
const THEME_KEY = 'velm.theme';
/** How long a save waits for the host's answer: a save dialog may sit open a long time. */
const SAVE_LIMIT_MS = 10 * 60 * 1000;

const params = new URLSearchParams(location.search);
const options = readOptions(location.search);
const hosted = options.embed && isFramed(window);
const status = document.getElementById('velm-status');
const canvas = document.getElementById('canvas');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `init()` has run. Before it, every wasm export throws — not "answers a fallback". */
let wasmReady = false;
/** Whether the shell asked this tab to stand still. Applied as soon as the module can hear it. */
let wantPaused = false;
/** The look last applied: re-applied to the canvas the moment the wasm module exists. */
const look = {
  theme: parseTheme(document.documentElement.getAttribute('data-velm-theme')) ?? 'light',
  colors: {},
  font: null,
  /** The host's 12/24-hour clock, or `null` to follow the language (`embed.js` `parseClock`). */
  clock: null,
  /** The host's language, or `null` to follow the browser's (`embed.js` `parseLocale`). */
  locale: null,
};

/** The board's name for the bar, when the shell said it. */
let boardTitle = null;

/** VF2's link-card fill (`links.js` `mountLinkPreviews`): `{module, loop}` once mounted. */
let linkPreviews = null;
/** The machine's faces for scripts and emoji Inter lacks (`fonts.js`, QA-4), once mounted. */
let fontLoop = null;

/** What is said when what was pasted or dropped while the board opened cannot go on it. */
const HELD_READ_ONLY = 'This board cannot be edited, so what you pasted or dropped was not added.';
const HELD_NO_TOOLS = 'The board’s editing tools did not load, so what you pasted or dropped was not added.';

/**
 * The window `links.js` and `fonts.js` are handed. They ask nothing while `document.hidden`, but
 * a tab the shell has put behind another (`velm:visibility`, `wantPaused`) is not hidden in that
 * sense — only a whole page is — so its `document.hidden` is this tab's own visibility as well.
 * `fetch` is looked up at each call, so `embed.js`'s authorising fetch is the one used.
 */
const loopWindow = {
  fetch: (...args) => window.fetch(...args),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (timer) => window.clearTimeout(timer),
  document: {
    get hidden() {
      return wantPaused || document.hidden;
    },
  },
};

/**
 * The link-card fill as `velmReports.links()` shows it: a copy of the loop's counters and how
 * many cards on screen still lack something (`velm_link_wants`, which only reads). `mounted:
 * false` on a page with no loop — not editable, or no `links.js` in this build.
 */
/** `velmReports.fonts()`: the font loop's state and the board's NO GLYPH count. */
function fontReport() {
  const board = typeof velm.velm_font_report === 'function' ? velm.velm_font_report() : 'none';
  if (!fontLoop) return { mounted: false, board };
  const { state } = fontLoop;
  return {
    mounted: true,
    live: state.live,
    off: state.off,
    out: state.out,
    queued: state.queue.length,
    asked: state.asked,
    loaded: state.loaded.map((face) => ({ ...face })),
    board,
  };
}

function linkReport() {
  if (!linkPreviews) return { mounted: false };
  const { module, loop } = linkPreviews;
  let wanting = null;
  try {
    wanting = module.readWants(velm.velm_link_wants()).length;
  } catch {
    /* unknown */
  }
  const { live, off, out, seen, ready } = loop.state;
  const hidden = loopWindow.document.hidden;
  return { mounted: true, live, off, out, asked: seen.size, waiting: ready.length, wanting, hidden };
}

/** Name the board on the bar: `chrome.js` listens for this, mounted or not yet. */
function nameBoard(title) {
  if (typeof title !== 'string' || !title || title === boardTitle) return;
  boardTitle = title;
  window.dispatchEvent(new CustomEvent('velm:boardtitle', { detail: { title } }));
}

/** Air between an island and a fitted board, in CSS pixels. */
const ISLAND_AIR = 8;

/**
 * How far the board's floating islands reach in from the canvas's edges, in CSS pixels: an
 * island's distance from the edge plus its own depth — `--velm-inset` + `--velm-control` + two
 * `--velm-island-pad`, which is the tool column's width and every island's height — plus
 * `ISLAND_AIR`. Every fit keeps the board inside the canvas less this on all four sides
 * (`set_fit_inset`, `crates/vellum-web/src/view.rs`), so no edge of it opens under an island.
 *
 * Measured through a probe rather than parsed: a token written as `calc()`, or switched by
 * a media query (a touch screen, a narrow window), still resolves to pixels. The inset is the
 * larger of the token and the device's safe area, as the islands place themselves.
 */
function islandReach(doc) {
  const probe = doc.createElement('div');
  probe.style.cssText =
    'position:fixed;left:0;top:0;height:0;visibility:hidden;pointer-events:none;width:calc(' +
    'max(var(--velm-inset, 16px), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px),' +
    ' env(safe-area-inset-top, 0px), env(safe-area-inset-bottom, 0px))' +
    ' + var(--velm-control, 32px) + 2 * var(--velm-island-pad, 4px))';
  doc.body.append(probe);
  const reach = probe.getBoundingClientRect().width;
  probe.remove();
  return Number.isFinite(reach) && reach > 0 ? reach + ISLAND_AIR : 64;
}

/** A failure, in the status line and the console — a wasm failure nobody can see is no report. */
function fail(message) {
  if (status) status.textContent = message;
  console.error(message);
}

/**
 * A passing remark, in the status line: once the board is up `status.js` shows what is written
 * there as a toast, as it does `tools.js`'s `say`.
 */
function remark(message) {
  if (status && message) status.textContent = message;
}

/**
 * Hands back what was held while the board opened (QA-6): pastes as the same paste again, a
 * drop to pictures.js, one picture after the other.
 */
function giveBack(held, pictures) {
  return held.release({
    drop: (record) => (pictures ? pictures.placeDrop(record) : false),
    idle: () => (pictures ? pictures.idle() : Promise.resolve()),
  });
}

/** Tell VH's `status.js` (or anyone else) how boot is going. */
function announce(state) {
  window.dispatchEvent(new CustomEvent('velm:boot', { detail: state }));
}

/**
 * Put a theme on the page and, once it exists, on the canvas. `next` replaces the colours and
 * the font (a theme message without colours means "no host colours"); with no argument the
 * current look is re-applied, which is how the canvas catches up after `init()`.
 */
function wearTheme(next) {
  if (next) {
    look.theme = parseTheme(next.theme) ?? look.theme;
    look.colors = sanitizeColors(next.colors);
    look.font = sanitizeFont(next.font);
    look.clock = parseClock(next.clock);
    look.locale = parseLocale(next.locale);
  }
  const applied = applyTheme(document, window, look);
  if (wasmReady) {
    applyLocale();
    if (typeof velm.set_theme === 'function') velm.set_theme(applied);
    // `false` is a value that is not a hex colour: the palette's own then, never a stale one.
    if (typeof velm.set_accent === 'function' && !velm.set_accent(chromeAccent())) velm.set_accent('');
  }
  return applied;
}

/**
 * The language the board reads Han by — the host's, else the browser's — handed to the text
 * engine, which lays its words out again when that changes how Han is drawn. Called with
 * every look (so before `start`, and the first frame is drawn in it) and when the browser's
 * language changes.
 */
function applyLocale() {
  if (typeof velm.velm_set_locale === 'function') velm.velm_set_locale(localeFor(look.locale, window));
}

/**
 * The accent the chrome wears — the host's, else `tokens.css`'s — so the selection ring on the
 * board and the toolbar around it are one colour. Passing `''` would put the canvas back on the
 * palette's own accent (light's is the native teal), which the chrome does not wear.
 */
function chromeAccent() {
  if (look.colors.accent) return look.colors.accent;
  try {
    return getComputedStyle(document.documentElement).getPropertyValue('--velm-accent').trim();
  } catch {
    return '';
  }
}

function rememberTheme(theme) {
  try {
    sessionStorage.setItem(THEME_KEY, theme);
  } catch {
    /* storage may be off; the theme still applied */
  }
}

/** `velm.boot_status()` as an object, tolerant of a build that predates it. */
function bootStatus() {
  if (typeof velm.boot_status !== 'function') {
    return velm.camera_report() === 'none' ? { state: 'starting' } : { state: 'ready' };
  }
  try {
    return JSON.parse(velm.boot_status());
  } catch {
    return { state: 'starting' };
  }
}

/** Wait until boot has either drawn the board or said why it could not. */
async function settle() {
  const began = Date.now();
  for (;;) {
    const state = bootStatus();
    if (state.state !== 'starting') return state;
    if (Date.now() - began > BOOT_LIMIT_MS) {
      return { state: 'failed', code: 'internal', message: 'The board took more than a minute to open.' };
    }
    await wait(BOOT_POLL_MS);
  }
}

/** Forward to the shell, keeping the query: a host framed the board page directly. */
function forwardToShell() {
  const target = new URL('./boards.html', location.href);
  target.search = location.search;
  location.replace(target.href);
}

/** No board named: the library if a server answers, the static development board if not. */
async function libraryOrStatic() {
  try {
    const response = await fetch('/api/v1/health', { cache: 'no-store' });
    // 401/403 is a server that wants its passphrase first: still the library, which asks.
    if (response.ok || response.status === 401 || response.status === 403) {
      forwardToShell();
      return true;
    }
  } catch {
    /* no server: the static route */
  }
  return false;
}

/** A module that may not have landed in this build yet, or `null`. */
async function optional(path) {
  try {
    return await import(path);
  } catch {
    return null;
  }
}

/**
 * Mounts one module's part of the board, and answers what the mount answered — or `null`,
 * with the error in the console, when it threw.
 *
 * ⚠ **One module that throws must not stop the ones after it.** They are mounted one after
 * another and written by different hands; before this, a bad build of any one of them (say
 * the newest) left the board without its find bar, its exporter or its palette, and the
 * error took `openBoard` down with it.
 */
function mountPart(name, mount) {
  try {
    return mount();
  } catch (error) {
    console.error(`velm: ${name} did not mount`, error);
    return null;
  }
}

/**
 * Whether the board's edits are all on the server, asked until they are or the limit passes.
 *
 * ⚠ `push_state` and not `push_unsaved`: the latter answers `false` for both "clean" and "a
 * frame holds the viewer", and this is the one caller that cannot tell the two apart by
 * waiting. `push_now` clears any backoff first, so a server that was down a minute ago and is
 * up now is asked immediately rather than at the end of a sixty-second wait.
 */
async function flush() {
  if (!wasmReady) return false;
  if (typeof velm.push_state !== 'function') {
    return typeof velm.push_unsaved === 'function' ? velm.push_unsaved() : false;
  }
  if (typeof velm.push_now === 'function') velm.push_now();
  const began = Date.now();
  for (;;) {
    const state = velm.push_state();
    if (state === 'clean' || state === 'off' || state === 'starting') return false;
    if (Date.now() - began > FLUSH_LIMIT_MS) return true;
    if (state === 'unsaved' && typeof velm.push_now === 'function') velm.push_now();
    await wait(100);
  }
}

/**
 * Saving a file inside a host that saves files itself (`files: "host"` in its init — a web
 * view that drops `<a download>`). An exporter raises a cancelable `velm:save-file` event on
 * `window` with `detail: {name, type, blob}`; this takes it, hands the bytes up, and sets
 * `detail.saving` to a promise of whether the file was saved (`false`: cancelled or failed).
 * A host that does not say so is never asked: the exporter's own download runs.
 */
function handFilesToHost(host) {
  let serial = 0;
  const waiting = new Map();
  host.on('velm:file-saved', (data) => {
    const finish = waiting.get(data.id);
    if (finish) finish(data.saved === true, data.error);
  });
  window.addEventListener('velm:save-file', (event) => {
    const detail = event.detail;
    if (!detail || typeof Blob === 'undefined' || !(detail.blob instanceof Blob)) return;
    if (detail.blob.size > MAX_SAVE_BYTES) return;
    event.preventDefault();
    serial += 1;
    const id = `save-${serial}`;
    // `true` once the host wrote the file, `false` when the person cancelled (or, after ten
    // minutes, when nobody knows: nothing is said), and a rejection with the host's own words
    // when the write failed, which `export.js` says (QA-2, VWEB 18:40).
    detail.saving = new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(false), SAVE_LIMIT_MS);
      function finish(saved, error) {
        clearTimeout(timer);
        waiting.delete(id);
        if (!saved && typeof error === 'string' && error.trim()) reject(new Error(error.trim().slice(0, 300)));
        else resolve(saved);
      }
      waiting.set(id, finish);
      detail.blob.arrayBuffer().then(
        (bytes) =>
          host.post('velm:save-file', {
            id,
            name: cleanFileName(detail.name),
            // `mime`, not `type`: the envelope's own `type` would overwrite it.
            mime: cleanMimeType(detail.type || detail.blob.type),
            bytes,
          }),
        () => finish(false, 'the file could not be read'),
      );
    });
  });
}

/**
 * Put the item with document id `item` (`42@7`) on screen, selected. `busy` means a frame held
 * the board, so it is asked again; any other answer (`ok`, `missing`, `bad`) is final.
 */
async function revealItem(item) {
  if (!/^\d+@\d+$/.test(item) || typeof velm.velm_reveal_item !== 'function') return;
  for (let i = 0; i < 50; i++) {
    if (velm.velm_reveal_item(item) !== 'busy') return;
    await wait(20);
  }
}

/** The board's title from the server's list, for a standalone page. Best effort. */
async function nameFromServer(id, token) {
  try {
    const headers = token ? { authorization: `Bearer ${token}` } : undefined;
    const response = await fetch('/api/v1/boards', { cache: 'no-store', headers });
    if (!response.ok) return;
    const boards = await response.json();
    if (!Array.isArray(boards)) return;
    const row = boards.find((board) => board && board.id === id);
    if (row && typeof row.title === 'string') nameBoard(row.title);
  } catch {
    /* the id stays on the bar */
  }
}

/** Tell the shell when this board starts or stops holding unsaved work, for its tab's dot. */
function watchState(host, id) {
  let last = null;
  setInterval(() => {
    const state = typeof velm.push_state === 'function' ? velm.push_state() : 'clean';
    if (state === 'busy') return;
    const unsaved = state === 'unsaved';
    if (unsaved === last) return;
    last = unsaved;
    host.post('velm:state', { page: 'board', board: { id }, unsaved });
  }, STATE_POLL_MS);
}

async function main() {
  if (hosted && !options.tab) {
    forwardToShell();
    return;
  }
  // ⚠ **What is pasted or dropped while the board opens is held from here** (QA-6), and handed
  // back once everything that takes it is mounted. Before, a paste in that gap found no
  // listener, or a board that answered "not editable", and was gone without a word.
  const held = holdInput(window, { say: remark });
  const board = { editing: false, pictures: null };
  try {
    await openBoard(held, board);
  } finally {
    // Whichever way the board went, nothing stays held: a hold left on would swallow every
    // later paste. Each does nothing once the board has released or refused.
    if (board.editing) void giveBack(held, board.pictures);
    else held.refuse(null);
  }
}

/**
 * Everything after the hold: the connection, the module, the board, its interface.
 * `board.editing` and `board.pictures` say what `main` may hand held input to.
 */
async function openBoard(held, board) {
  // VH's loading / error / no-WebGPU states, when that module is in this build.
  const statusModule = await optional('./status.js');
  if (statusModule && typeof statusModule.mountStatus === 'function') statusModule.mountStatus(document);

  // ── the connection ──────────────────────────────────────────────────────
  let host = null;
  let token = null;
  let apiBase = null;
  if (hosted) {
    host = connectToHost({ page: 'board', board: options.board });
    let answer;
    try {
      answer = await host.ready;
    } catch (refusal) {
      fail(refusal.message || 'The host app did not answer.');
      announce({ state: 'failed', code: refusal.code || 'init-timeout', message: refusal.message });
      return;
    }
    installAuthorizedFetch(window, answer.connection);
    // Links go to whoever can open them: the host app (Electron refuses `window.open` in its
    // window), or — in a shell with no host above it — this page itself, which the click that
    // asked for it is allowed to do.
    if (answer.init.links !== 'window') installLinkHandoff(window, host.post);
    // Another board is the shell's to open: a hit in the find bar's *All boards*, the board an
    // import made. Without this a tab can only say it cannot (`search.js` `openBoardElsewhere`).
    installBoardHandoff(window, host.post);
    if (answer.init.files === 'host') handFilesToHost(host);
    apiBase = answer.connection.bootBase;
    boardTitle = answer.init.title;
    rememberTheme(wearTheme(answer.init));
    host.on('velm:init', (data) => {
      // A restarted server: `embed.js` has already moved the connection; the look and the name
      // are ours.
      if (parseTheme(data.theme)) rememberTheme(wearTheme(data));
      nameBoard(typeof data.title === 'string' ? data.title.trim().slice(0, 500) : null);
    });
    // The way back to the library from inside a board — `status.js`'s *All boards* on a
    // failure, for one. A tab must never load the library inside itself.
    window.velmShowLibrary = () => host.post('velm:show-library');
    host.on('velm:set-theme', (data) => {
      if (parseTheme(data.theme)) rememberTheme(wearTheme(data));
    });
    host.on('velm:visibility', (data) => {
      wantPaused = data.visible === false;
      if (wasmReady && typeof velm.set_paused === 'function') velm.set_paused(wantPaused);
    });
    host.on('velm:flush', (data) => {
      void flush().then((unsaved) => host.post('velm:flushed', { id: data.id, unsaved }));
    });
  } else {
    // A standalone page has nobody to ask: `?theme=` if given, the machine's otherwise — and
    // following the machine live, because a page that stays light after the OS went dark is
    // wrong in exactly the way the host's theme bridge exists to prevent.
    token = params.get('token');
    const wanted = parseTheme(options.theme);
    wearTheme({ theme: wanted ?? systemTheme(window) });
    if (!wanted && window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        wearTheme({ theme: systemTheme(window), colors: look.colors, font: look.font, clock: look.clock, locale: look.locale });
      });
    }
  }

  await init();
  wasmReady = true;
  wearTheme();
  // The browser's language changed (a host that named none follows it): Han is read anew.
  window.addEventListener('languagechange', () => applyLocale());
  if (wantPaused && typeof velm.set_paused === 'function') velm.set_paused(true);
  // Read-only reports for a test harness (`web/tests/e2e.mjs`), and only with `?debug=1`:
  // nothing here can change the board.
  if (params.get('debug') === '1') {
    window.velmReports = Object.freeze({
      boot: () => bootStatus(),
      theme: () => (typeof velm.theme_report === 'function' ? velm.theme_report() : null),
      push: () => (typeof velm.push_state === 'function' ? velm.push_state() : null),
      sync: () => (typeof velm.sync_status === 'function' ? velm.sync_status() : null),
      paused: () => wantPaused,
      camera: () => (typeof velm.camera_report === 'function' ? velm.camera_report() : null),
      view: () => (typeof velm.view_report === 'function' ? velm.view_report() : null),
      links: () => linkReport(),
      fonts: () => fontReport(),
      /** QA-6's hold: `holding` until the board can take input, then `released` or `refusing`. */
      held: () => ({ mode: held.mode, size: held.size }),
      /** The host's locale (`null` when it named none) and the one handed to the engine. */
      locale: () => ({ host: look.locale, applied: localeFor(look.locale, window) }),
      /** `velm_edit_report` read: editing on, items selected, a drag, a marquee, items. */
      edit: () => {
        if (typeof velm.velm_edit_report !== 'function') return null;
        const [editing, selected, dragging, marquee, items] = String(velm.velm_edit_report()).split(' ').map(Number);
        return { editing: editing === 1, selected, dragging: dragging === 1, marquee: marquee === 1, items };
      },
      /** What the board holds on the GPU (`rest.rs`): how rested, its canvas, samples, glyph pages, pictures. */
      gpu: () => (typeof velm.gpu_report === 'function' ? JSON.parse(velm.gpu_report()) : null),
    });
    // The one knob a test may turn, and it changes no board: how soon a hidden board gives its
    // GPU memory back (`rest.rs`, 2 s and 60 s otherwise), so a test need not wait a minute.
    window.velmRestDelays = (restMs, sleepMs) =>
      typeof velm.set_rest_delays === 'function' ? velm.set_rest_delays(restMs, sleepMs) : false;
  }

  const id = options.board;
  if (!id) {
    if (hosted) {
      const message = 'No board was named for this tab.';
      fail(message);
      announce({ state: 'failed', code: 'board-missing', message });
      host.post('velm:error', { code: 'board-missing', message, fatal: false });
      return;
    }
    if (await libraryOrStatic()) return;
  }

  if (!navigator.gpu) {
    const message =
      'This browser has no WebGPU, which Velm draws with. Use a current Safari (macOS 26 or later), Chrome or Edge.';
    fail(message);
    announce({ state: 'failed', code: 'no-webgpu', message });
    if (host) host.post('velm:error', { code: 'no-webgpu', message, fatal: false });
    return;
  }

  // ── the board ──────────────────────────────────────────────────────────
  // In a host the addresses are absolute under the API base and carry no token: `embed.js`
  // adds it to every request under that base, as a header. Standalone, they are relative and
  // carry the `?token=` the link brought, exactly as before.
  const withAuth = (url) =>
    url + (token ? (url.includes('?') ? '&' : '?') + `token=${encodeURIComponent(token)}` : '');
  let boardUrl;
  let blobBase;
  let blobSuffix = '';
  if (hosted) {
    boardUrl = new URL(`api/v1/boards/${encodeURIComponent(id)}/snapshot`, apiBase).href;
    blobBase = new URL('api/v1/blobs/', apiBase).href;
    // A beacon cannot carry the token header; the unload flush goes out as a keepalive fetch.
    if (typeof velm.set_flush_by_fetch === 'function') velm.set_flush_by_fetch(true);
  } else {
    boardUrl = id ? withAuth(`/api/v1/boards/${encodeURIComponent(id)}/snapshot`) : './board.bin';
    blobBase = id ? '/api/v1/blobs/' : './blobs/';
    blobSuffix = id && token ? `?token=${encodeURIComponent(token)}` : '';
  }
  // Before `start`, so the board opens already clear of the islands; again on a resize, which
  // is where a media query changes the islands' size.
  if (typeof velm.set_fit_inset === 'function') {
    const fitClear = () => velm.set_fit_inset(islandReach(document));
    fitClear();
    window.addEventListener('resize', fitClear);
  }
  velm.start('canvas', boardUrl, blobBase, blobSuffix);

  // The bar. ⚠ In a board tab there is no Back and no name: the tab strip is both, and a Back
  // link here would load the whole library *inside* the tab.
  const { mountChrome } = await import('./chrome.js');
  mountChrome(velm, {
    canvas,
    boardId: hosted ? null : id,
    // In a tab the shell says the name (and says it again on a rename); `boardId` stays null
    // there, which is what keeps Back — a link to the library — off a board inside a tab.
    boardTitle: hosted ? boardTitle : null,
    token: hosted ? null : token,
  });

  // Standalone, the bar shows the id until the name is known: asked once, beside the boot.
  if (!hosted && id) void nameFromServer(id, token);

  // The machine's own faces for the scripts and emoji Inter lacks, from velmd, as the board's
  // words need them (QA-4). Every board, read-only ones too: drawing words is not an edit.
  // Started before the board has settled, so the first frames' words are asked for at once.
  const fonts = await optional('./fonts.js');
  if (fonts && typeof fonts.mountFonts === 'function') {
    fontLoop = mountPart('fonts.js', () =>
      fonts.mountFonts(velm, {
        apiBase: hosted ? apiBase.replace(/\/+$/, '') : '',
        token: hosted ? null : token,
        win: loopWindow,
      }),
    );
    // What an export waits on for its words' faces (QA-12, `export.js` `prepareGlyphs`): handed
    // to `export.js` below, and here for a test harness that drives an export itself.
    if (fontLoop && typeof fontLoop.settle === 'function') window.velmFonts = { settle: fontLoop.settle };
  }

  const booted = await settle();
  announce(booted);
  if (booted.state !== 'ready') {
    fail(booted.message || 'The board could not be opened.');
    if (host) {
      host.post('velm:error', {
        code: booted.code || 'internal',
        message: booted.message || '',
        fatal: booted.code === 'unauthorized' || booted.code === 'api-unreachable',
      });
    }
    return;
  }
  // The find bar, once it is mounted (below), and a hit's words that came before it was.
  let finder = null;
  let pendingArrival = null;
  if (host) {
    // A search result names an item (`&item=42@7`); in a tab the shell can ask again later, for
    // a hit on this board while it is open. Listened for **before** `velm:ready`: the shell
    // sends a reveal it kept for a tab that was still loading the moment the tab says ready,
    // and a message nobody listens for yet is gone. A hit's words (`find`) go to the find bar,
    // as a new tab's `?find=` does; one that comes before the bar is mounted waits for it.
    host.on('velm:reveal', (data) => {
      void (async () => {
        if (typeof data.item === 'string') await revealItem(data.item);
        if (typeof data.find !== 'string' || !data.find) return;
        const arrival = { find: data.find, item: typeof data.item === 'string' ? data.item : null };
        if (finder && typeof finder.arrive === 'function') finder.arrive(arrival);
        else pendingArrival = arrival;
      })();
    });
  }

  // The item in the address, put on screen. Here, before the board can be edited, its select
  // does not take; `find.js` selects the arrived item itself once it is mounted (VG, 17:28).
  const item = params.get('item');
  if (item) await revealItem(item);

  // ⚠ **The editing interface, and only when this board can actually be edited.** `can_edit()`
  // answers "no" for a static `./board.bin`: a toolbar whose effects would live and die in the
  // tab is a promise this client must not make. Polled, because it answers "wait" while a frame
  // holds the viewer — asking once got a coin flip and silently drew no toolbar.
  let editable = 'wait';
  for (let i = 0; i < 100 && editable === 'wait'; i++) {
    editable = typeof velm.can_edit === 'function' ? velm.can_edit() : 'no';
    if (editable === 'wait') await wait(20);
  }
  if (editable === 'yes') {
    try {
      // ⚠ **Loaded first, then mounted together in one task** (QA-6). pictures.js is the
      // paste listener and tools.js turns editing on (`set_editing(true)`): with an `await`
      // between the two, a paste landing in that gap was taken and answered "not editable".
      const [picturesModule, toolsModule, inspectModule] = await Promise.all([
        import('./pictures.js'),
        import('./tools.js'),
        import('./inspect.js'),
      ]);
      // Before the toolbar, because the toolbar is given its picker. `mountPictures` answers
      // `null` when there is nowhere to upload to, and the Image tool then says so.
      const pictures = picturesModule.mountPictures(velm, { canvas, blobBase, blobSuffix });
      toolsModule.mountTools(velm, { canvas, onPickPicture: pictures ? () => pictures.pick() : undefined });
      inspectModule.mountInspector(velm, { canvas });
      board.pictures = pictures;
      board.editing = true;
    } catch (error) {
      // The board still shows and syncs; only its editing interface is missing. Said, and the
      // tab still says ready below — a tab that never does is one the shell shows loading.
      fail(`The board's editing tools could not load: ${String(error && error.message ? error.message : error)}`);
      held.refuse(HELD_NO_TOOLS);
    }
  } else {
    // Nothing can be added here: what was pasted or dropped is said, now and from now on,
    // rather than lost in silence — or, for a dropped file, opened by the browser in place of
    // the board.
    held.refuse(HELD_READ_ONLY);
  }

  // ⚠ **Ready only now** (QA-6): once the paste listener is there and editing is on, so a
  // host or a shell that acts on `velm:ready` — a paste, a reveal it kept — finds a board that
  // can take it. Before this, ready went out as soon as the board had drawn.
  if (host) {
    host.post('velm:ready', { page: 'board', board: { id } });
    watchState(host, id);
  }

  // Find, outside the `editable` gate: a read is wanted most on a board you cannot edit. Mounted
  // after tools.js so its capture keydown registers first — Escape is then a ladder, not a race.
  const { mountFind } = await import('./find.js');
  finder = mountPart('find.js', () => mountFind(velm, { canvas, apiBase: hosted ? apiBase.replace(/\/+$/, '') : '' }));
  if (pendingArrival && finder && typeof finder.arrive === 'function') finder.arrive(pendingArrival);
  pendingArrival = null;

  // VG's export, history and Miro paste — export for every board, the other two only where a
  // change can be saved. Each is skipped if its file is not in this build yet. ⚠ In a host the
  // token handed to them is `null`: every request under the API base is authorised by embed.js.
  // `apiBase` is the API's root with no trailing slash, `''` when it is this page's origin.
  const apiRoot = hosted ? apiBase.replace(/\/+$/, '') : '';
  const mountArgs = { canvas, boardId: id, token: hosted ? null : token, apiBase: apiRoot, blobBase, blobSuffix };
  const exporter = await optional('./export.js');
  if (exporter && typeof exporter.mountExport === 'function') {
    mountPart('export.js', () => exporter.mountExport(velm, { ...mountArgs, fonts: fontLoop }));
  }
  if (editable === 'yes') {
    const history = await optional('./history.js');
    if (history && typeof history.mountHistory === 'function') mountPart('history.js', () => history.mountHistory(velm, mountArgs));
    const importer = await optional('./import.js');
    if (importer && typeof importer.mountImport === 'function') {
      const imported = mountPart('import.js', () => importer.mountImport(velm, mountArgs));
      // The door the palette's *Import from Miro…* opens (VP-VIEW's board-extras.js), unless
      // import.js put one there itself.
      if (imported && typeof imported.open === 'function' && !window.velmImport) window.velmImport = imported;
    }
    // VF2's link cards filling themselves in from velmd's `/api/v1/link-preview` (sidecar mode
    // only; a server without the route answers 404 and the loop stops asking). Only here,
    // where the board can be edited: a fill is a write. It reads `window.fetch` at each call,
    // so in a host `embed.js` authorises it like every other request.
    const links = await optional('./links.js');
    if (links && typeof links.mountLinkPreviews === 'function') {
      const loop = mountPart('links.js', () => links.mountLinkPreviews(velm, { apiBase: apiRoot, token: hosted ? null : token, win: loopWindow }));
      if (loop) linkPreviews = { module: links, loop };
      // Settings ▸ *Fetch link previews* (VP-VIEW's board-extras.js raises this at its mount
      // with the stored value, and on every change). Off: the loop stops, as velmd then answers
      // offline cards. On again: a fresh loop, which asks again from nothing seen.
      window.addEventListener('velm:link-previews', (event) => {
        const on = !(event.detail && event.detail.on === false);
        if (!on && linkPreviews) {
          linkPreviews.loop.stop();
          linkPreviews = null;
        } else if (on && !linkPreviews) {
          const again = mountPart('links.js', () => links.mountLinkPreviews(velm, { apiBase: apiRoot, token: hosted ? null : token, win: loopWindow }));
          if (again) linkPreviews = { module: links, loop: again };
        }
      });
    }
    // VP-ARRANGE's Arrange menu, Zoom to selection, Save as… and the clipboard shared by board
    // tabs (coordination.md 18:30).
    const arrange = await optional('./arrange.js');
    if (arrange && typeof arrange.mountArrange === 'function') mountPart('arrange.js', () => arrange.mountArrange(velm, mountArgs));
  }

  // VP-VIEW's palette (⌘K), shortcuts sheet, About, minimap, start view, presentation and
  // settings (coordination.md 18:45).
  const extras = await optional('./board-extras.js');
  if (extras && typeof extras.mountBoardExtras === 'function') {
    mountPart('board-extras.js', () =>
      extras.mountBoardExtras(velm, { ...mountArgs, host, hosted, editable: editable === 'yes', item: params.get('item') }),
    );
  }

  // ⚠ **Everything that takes a paste or a drop is mounted now** — pictures.js, tools.js,
  // import.js's Miro paste, arrange.js's items — so what was held while the board opened goes
  // back, in the order it came (QA-6). Not awaited: a held picture may take a while to send.
  if (board.editing) void giveBack(held, board.pictures);

  // Fixtures, on request — the only honest check of an input path, runnable on the device.
  const fixture = params.get('selftest');
  if (fixture === 'perf') {
    const { runPerfFixture } = await import('./selftest.js');
    await runPerfFixture(velm);
  } else if (fixture === 'edit') {
    const { runEditFixture } = await import('./selftest.js');
    await runEditFixture(velm, canvas);
  } else if (fixture === 'touch') {
    const { runTouchFixture } = await import('./selftest.js');
    runTouchFixture(velm, canvas);
  }
}

main().catch((error) => {
  const message = String(error && error.message ? error.message : error);
  fail(message);
  announce({ state: 'failed', code: 'internal', message });
});
