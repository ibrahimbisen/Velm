// Velm inside a host application: the handshake, the credential and the theme.
//
// # What this is for
//
// Open Bot Code shows Velm as one of its own tabs: this bundle in a **same-origin** iframe,
// talking to a `velmd` sidecar on `127.0.0.1` that the host started with a random port and a
// random token. Same-origin is not a preference — measured in WKWebView, a cross-origin iframe
// drops WebGPU from ~190 fps to 30 — so the page and the API are on **different origins** and
// every API call is a cross-origin request carrying `Authorization: Bearer`.
//
// The contract with the host is `docs/embed/protocol.md`. This file is its Velm half, used by
// both pages that can be framed: `boards.html` (the library and the board tabs, `shell.js`)
// and `index.html` (one board, `viewer.js`). A board tab is itself framed by the shell, and
// the shell answers it with exactly the messages the host answers the shell with — so there
// is one protocol, spoken at two levels, and one implementation of each side of it.
//
// # The rules this file exists to keep
//
// - **The token is never in a URL.** It arrives by `postMessage`, lives in this module's
//   memory, and leaves only as an `Authorization` header — added by `installAuthorizedFetch`
//   to requests bound for the API base and to nothing else. Not in `localStorage`, not in
//   `sessionStorage`, not in a link, not in a log line.
// - **Only the parent window, and only on this origin.** A message is read only when
//   `event.source === window.parent` *and* `event.origin === location.origin`; a page whose
//   own origin is opaque (`"null"`) reads none at all, because two opaque origins compare
//   equal as strings and prove nothing. Nothing here reads a property of `window.parent`
//   other than calling its `postMessage` (the host's own rule: the iframe runs with every
//   right of the host's renderer, so it touches nothing it does not need).
// - **Everything that arrives is validated.** A theme is one of two words, a colour is a hex
//   literal, a font is a short string with no CSS syntax in it, an API base is an http(s)
//   URL with no credentials. Anything else is dropped, not coerced.
//
// # ⚠ Everything above the `install*` functions is pure
//
// It takes its `window`, `document` and `URL` as arguments and touches nothing at import
// time, so `web/tests/embed.test.mjs` drives it under `node --test` with no browser.

/** The protocol version both sides put on every message. */
export const PROTOCOL = 1;

/** How long a framed page waits for `velm:init` before it says so. */
export const INIT_TIMEOUT_MS = 15000;

/** How often an unanswered `velm:hello` is repeated while waiting. */
export const HELLO_INTERVAL_MS = 500;

/** The two themes. A host that sends anything else is ignored rather than guessed at. */
export const THEMES = Object.freeze(['light', 'dark']);

/**
 * The host's palette, and the custom properties each colour lands on.
 *
 * `web/tokens.css` (VH) derives every other token — hover, rings, tints, focus — from these, so
 * this short list is enough for the chrome to wear the host's colours exactly.
 */
export const HOST_COLOR_VARS = Object.freeze({
  canvas: ['--velm-bg'],
  surface: ['--velm-surface', '--velm-float'],
  raised: ['--velm-surface-raised'],
  border: ['--velm-border'],
  text: ['--velm-text'],
  muted: ['--velm-text-muted'],
  accent: ['--velm-accent'],
  accentText: ['--velm-accent-text'],
  onAccent: ['--velm-on-accent'],
  danger: ['--velm-danger'],
});

/** The font family the host uses, on this property. */
export const HOST_FONT_VAR = '--velm-font-sans';

/** Error codes a framed page can send in `velm:error`. Documented in protocol.md. */
export const ERROR_CODES = Object.freeze([
  'no-webgpu',
  'gpu-unavailable',
  'unauthorized',
  'api-unreachable',
  'board-missing',
  'bad-board',
  'init-timeout',
  'internal',
]);

/**
 * What the page's own URL asks for.
 *
 * `embed=1` turns the handshake on. `tab=1` marks a board page the Velm shell framed (so it is
 * not redirected to the shell). `api` is the API base — not a secret — and `board` names a
 * board. `theme` is honoured only outside a host, where there is nobody to send one.
 */
export function readOptions(search) {
  const params = new URLSearchParams(typeof search === 'string' ? search : '');
  return {
    embed: params.get('embed') === '1',
    tab: params.get('tab') === '1',
    api: params.get('api'),
    board: params.get('board') || null,
    theme: parseTheme(params.get('theme')) ?? (params.get('theme') === 'system' ? 'system' : null),
  };
}

/** `'light'`, `'dark'`, or `null` for anything else. */
export function parseTheme(value) {
  if (typeof value !== 'string') return null;
  const theme = value.trim().toLowerCase();
  return THEMES.includes(theme) ? theme : null;
}

/** The two clocks a host can name: 12-hour ("4:31 PM") and 24-hour ("16:31"). */
export const CLOCKS = Object.freeze(['12', '24']);

/**
 * The host's 12/24-hour clock: `'12'`, `'24'`, or `null` — **follow the language**, which is
 * what `Intl.DateTimeFormat` does when no `hourCycle` is given. The protocol sends a string;
 * the numbers `12` and `24` are read the same.
 *
 * ⚠ Only the host can say this. A web view formats a time by its language, and no web page
 * can read the system's 12/24-hour switch, so without the host's word the language decides.
 */
export function parseClock(value) {
  const said = typeof value === 'number' ? String(value) : value;
  return CLOCKS.includes(said) ? said : null;
}

/** The longest locale tag taken from a host: far longer than any real one, BCP 47 or POSIX. */
export const MAX_LOCALE_CHARS = 64;

/**
 * The language the host app is shown in, as a locale tag — `ja-JP`, `ko`, `zh-Hant-TW`, or a
 * POSIX one such as `ja_JP.UTF-8` — or `null`: **follow the web view's own language**.
 * A 2–8 letter language, then `-`, `_`, `.` or `@` parts of letters and digits; at most
 * `MAX_LOCALE_CHARS`. Anything else is `null`.
 *
 * It decides how Han characters with no kana or Hangul beside them are drawn — Japanese for
 * `ja…`, Korean for `ko…`, Chinese otherwise — which the desktop takes from the machine's
 * locale (`velm_set_locale`). A web view's `navigator.language` is the system's language in
 * the usual case; the host's word wins when the app has a language of its own.
 */
export function parseLocale(value) {
  if (typeof value !== 'string') return null;
  const tag = value.trim();
  if (!tag || tag.length > MAX_LOCALE_CHARS) return null;
  return /^[A-Za-z]{2,8}(?:[-_.@][A-Za-z0-9]{1,16})*$/.test(tag) ? tag : null;
}

/**
 * The locale a board reads Han by: the host's when it named one, else the browser's
 * `navigator.language`, else `''` (which the text engine reads as Chinese).
 */
export function localeFor(hostLocale, win) {
  const said = parseLocale(hostLocale);
  if (said) return said;
  const navigator = win && win.navigator;
  return parseLocale(navigator && typeof navigator.language === 'string' ? navigator.language : null) ?? '';
}

/** The most `find` words passed on with a board to open: the server's own query bound. */
export const MAX_FIND_CHARS = 256;
/** The most characters of a title passed on with a board to open. */
const MAX_TITLE_CHARS = 500;
/** A document id as the server writes one, `counter@peer` (both decimal), of sane length. */
const ITEM_ID = /^\d{1,20}@\d{1,20}$/;

/** The first `limit` code points of `text`, never cutting a surrogate pair in half. */
function clipChars(text, limit) {
  return Array.from(text).slice(0, limit).join('');
}

/**
 * A request to open a board — from the host, or from a board tab — validated:
 * `{id, title, item, find}`, or `null` when there is no usable board id.
 *
 * `id` is required: a non-empty string of at most 256 characters, as every board id the shell
 * keeps. The rest are optional and **dropped when malformed** rather than refusing the
 * request, because the board is what was asked for: `title` (trimmed, at most 500 characters;
 * the name to show until the library lists the board), `item` (a document id, `42@7`, to put
 * on screen), `find` (the words found, trimmed, at most `MAX_FIND_CHARS` characters).
 */
export function readBoardRequest(data) {
  if (!data || typeof data !== 'object') return null;
  const { id } = data;
  if (typeof id !== 'string' || id.length === 0 || id.length > 256) return null;
  const words = (value, limit) => {
    if (typeof value !== 'string') return null;
    const clipped = clipChars(value.trim(), limit).trim();
    return clipped || null;
  };
  return {
    id,
    title: words(data.title, MAX_TITLE_CHARS),
    item: typeof data.item === 'string' && ITEM_ID.test(data.item) ? data.item : null,
    find: words(data.find, MAX_FIND_CHARS),
  };
}

/**
 * The API base as an absolute URL ending in `/`, or `null` when it cannot be one.
 *
 * Empty or absent means **this page's own origin**, which is the standalone case and the
 * proxied one. Anything given must be http or https, must not carry a username or password
 * (a credential in a URL is the thing this whole file exists to prevent), and loses its
 * query and fragment: `api/v1/...` paths are appended to it, and a `?` left in the base would
 * swallow every one of them.
 */
export function normalizeApiBase(raw, pageHref) {
  let url;
  try {
    url = raw == null || String(raw).trim() === ''
      ? new URL('/', pageHref)
      : new URL(String(raw).trim(), pageHref);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

/** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`, lower-cased, or `null`. */
export function parseHexColor(value) {
  if (typeof value !== 'string') return null;
  const hex = value.trim().toLowerCase();
  return /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(hex) ? hex : null;
}

/** The host's colours, keeping only names this file knows and values that are hex. */
export function sanitizeColors(colors) {
  const out = {};
  if (!colors || typeof colors !== 'object') return out;
  for (const name of Object.keys(HOST_COLOR_VARS)) {
    const value = parseHexColor(colors[name]);
    if (value) out[name] = value;
  }
  return out;
}

/**
 * A font-family list, or `null`.
 *
 * Set as a custom property, so it cannot break out of its declaration — but a value carrying
 * `;`, braces, a backslash or `url(` is not a font list, and is refused rather than trusted.
 */
export function sanitizeFont(font) {
  if (typeof font !== 'string') return null;
  const value = font.trim();
  if (!value || value.length > 300) return null;
  if (/[;{}<>\\]|url\s*\(|expression\s*\(/i.test(value)) return null;
  return value;
}

/** A message in the protocol's envelope. */
export function envelope(type, fields = {}) {
  return { ...fields, type, protocol: PROTOCOL };
}

/**
 * The message an event carries, if it is one this page should read.
 *
 * `expectedSource` is the window allowed to speak: `window.parent` for a framed page, a tab's
 * `contentWindow` for the shell. Both identity and origin are checked — identity because any
 * window can post here, origin because a parent that navigated away is a different document.
 */
export function readMessage(event, expectedSource, ownOrigin) {
  if (!event || !ownOrigin || ownOrigin === 'null') return null;
  if (expectedSource == null || event.source !== expectedSource) return null;
  if (event.origin !== ownOrigin) return null;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (typeof data.type !== 'string' || !data.type.startsWith('velm:')) return null;
  if (data.protocol !== PROTOCOL) return null;
  return data;
}

/**
 * What `velm:init` (or a repeated one) hands this page, validated.
 *
 * `null` when there is no usable API base. The token may be absent — a host proxying the API
 * under its own origin can authenticate some other way — but when present it must be a
 * printable string with no whitespace, which is what a bearer token is.
 */
export function readInit(data, pageHref) {
  if (!data || typeof data !== 'object') return null;
  const apiBase = normalizeApiBase(data.apiBase ?? data.api ?? null, pageHref);
  if (!apiBase) return null;
  let token = null;
  if (typeof data.token === 'string' && data.token !== '') {
    if (!/^[\x21-\x7e]{1,512}$/.test(data.token)) return null;
    token = data.token;
  }
  return {
    apiBase,
    token,
    theme: parseTheme(data.theme),
    colors: sanitizeColors(data.colors),
    font: sanitizeFont(data.font),
    // The host's 12/24-hour clock; `null` follows the language (`parseClock`).
    clock: parseClock(data.clock),
    // The host's language, for how Han is drawn; `null` follows the browser's (`parseLocale`).
    locale: parseLocale(data.locale),
    // Between the Velm shell and its board tabs only (a host sends neither): the board's
    // title for the bar, and where a link goes — to the host (`"host"`, the default) or to a
    // window this page opens itself (`"window"`, a shell with no host above it).
    title: typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 500) : null,
    links: data.links === 'window' ? 'window' : 'host',
    // Optional, host to page: `"host"` when the host saves files itself (`velm:save-file`),
    // for a host whose web view drops `<a download>`. Anything else: the browser's download.
    files: data.files === 'host' ? 'host' : 'page',
    // Optional, host to page (protocol §9, VP-VIEW): `"host"` when the host shows Velm's
    // settings in its own settings page. Anything else: Velm's own Settings dialog.
    settings: data.settings === 'host' ? 'host' : 'page',
  };
}

/** The longest file name handed to a host to save, in UTF-16 units. */
export const MAX_FILE_NAME = 200;
/** The most bytes one `velm:save-file` carries: an export, not a backup of the disk. */
export const MAX_SAVE_BYTES = 512 * 1024 * 1024;

/**
 * A file name a save dialog may offer: no folder, no character Windows or macOS refuses, no
 * control character, not a dot file, at most `MAX_FILE_NAME` long, never empty.
 */
export function cleanFileName(name, fallback = 'Velm export') {
  let clean = typeof name === 'string' ? name : '';
  clean = clean.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  clean = clean.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  // A Windows device name (`CON`, `nul.txt`, `COM1`) is a file Windows cannot make.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean)) clean = `Velm ${clean}`;
  if (clean.length > MAX_FILE_NAME) {
    // Keep the extension when there is one: `.svg` is what tells the dialog what it saves.
    const dot = clean.lastIndexOf('.');
    const extension = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : '';
    clean = clean.slice(0, MAX_FILE_NAME - extension.length).trimEnd() + extension;
  }
  return clean || fallback;
}

/** A MIME type worth passing on (`type/subtype`, parameters dropped), else a byte stream. */
export function cleanMimeType(type) {
  const bare = typeof type === 'string' ? type.split(';')[0].trim().toLowerCase() : '';
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/.test(bare)
    ? bare
    : 'application/octet-stream';
}

/**
 * Where a request goes, and whether it carries the token.
 *
 * `connection.bootBase` is the base the page **built its URLs with** — the wasm module holds
 * its snapshot, sync and picture addresses for the life of the board — and `connection.base`
 * is where the API is **now**. They differ after the host restarts `velmd` on a new port and
 * re-sends `velm:init`; rewriting the prefix here is what lets an open board keep syncing,
 * and keep its unsent edits, without a reload.
 *
 * `null` for anything that is not under either base, which is left completely alone: the page's
 * own scripts, the wasm, the fonts, and above all **any other origin**, which must never see
 * the token.
 */
export function routeRequest(url, connection, pageHref) {
  if (!connection || !connection.base) return null;
  let href;
  try {
    href = new URL(String(url), pageHref).href;
  } catch {
    return null;
  }
  const bases = [connection.base];
  if (connection.bootBase && connection.bootBase !== connection.base) bases.unshift(connection.bootBase);
  for (const base of bases) {
    if (href === base || href.startsWith(base)) {
      return { url: connection.base + href.slice(base.length), authorize: Boolean(connection.token) };
    }
  }
  return null;
}

/** Whether a URL may be handed to the host to open: http and https only. */
export function isOpenableLink(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** The OS preference, for a page with no host to ask. */
export function systemTheme(win) {
  try {
    return win.matchMedia && win.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/** Whether this window is inside a frame. A cross-origin `parent` that throws counts as one. */
export function isFramed(win) {
  try {
    return win.parent !== win;
  } catch {
    return true;
  }
}

/**
 * Put a theme on the document: the attribute `tokens.css` keys on, `color-scheme` for the
 * browser's own controls, the host's colours as custom properties, and one event for every
 * module that draws something of its own.
 *
 * The host's colours are **replaced**, not merged, on every call: a property the last theme set
 * and this one does not name is removed, so a host that stops sending `danger` gets the token
 * sheet's own value back rather than last theme's.
 *
 * The clock rides with the look and is replaced the same way: `clock` `'12'` or `'24'` becomes
 * `<html data-velm-clock>`, which `history.js` `clockFrom(document)` reads each time it shows a
 * time; anything else removes the attribute, and times follow the language again.
 */
export function applyTheme(doc, win, { theme, colors = {}, font = null, clock = null } = {}) {
  const resolved = parseTheme(theme) ?? 'light';
  const root = doc.documentElement;
  if (!root) return resolved;
  const changed = root.getAttribute('data-velm-theme') !== resolved;
  root.setAttribute('data-velm-theme', resolved);
  const hours = parseClock(clock);
  if (hours) root.setAttribute('data-velm-clock', hours);
  else if (typeof root.removeAttribute === 'function') root.removeAttribute('data-velm-clock');
  if (root.style) {
    root.style.colorScheme = resolved;
    for (const names of Object.values(HOST_COLOR_VARS)) {
      for (const name of names) root.style.removeProperty(name);
    }
    root.style.removeProperty(HOST_FONT_VAR);
    for (const [key, value] of Object.entries(sanitizeColors(colors))) {
      for (const name of HOST_COLOR_VARS[key]) root.style.setProperty(name, value);
    }
    const family = sanitizeFont(font);
    if (family) root.style.setProperty(HOST_FONT_VAR, family);
  }
  try {
    const Event = win.CustomEvent;
    if (typeof Event === 'function') {
      win.dispatchEvent(new Event('velm:themechange', { detail: { theme: resolved, changed, clock: hours } }));
    }
  } catch {
    /* a page with no event support still has the attribute */
  }
  return resolved;
}

// ── the parts that touch a live window ───────────────────────────────────────

/**
 * The connection the page's requests are authorised against. Mutable on purpose: a repeated
 * `velm:init` updates it in place, and `installAuthorizedFetch` reads it on every request.
 */
export function createConnection({ apiBase, token }) {
  return { bootBase: apiBase, base: apiBase, token: token ?? null };
}

/** Point the connection somewhere new — a restarted sidecar's port and token. */
export function updateConnection(connection, { apiBase, token }) {
  if (apiBase) connection.base = apiBase;
  connection.token = token ?? null;
  return connection;
}

/**
 * Add the token to every request bound for the API, and to nothing else.
 *
 * ⚠ **`window.fetch` itself is replaced, and that is the point.** The wasm module calls
 * `window.fetch` through `web-sys`, which looks the property up on every call — so this one
 * wrapper covers the snapshot, the sync poll, the push, every picture and every module in
 * `web/` without any of them knowing a token exists. A module that builds `?token=` into a URL
 * is the bug this replaces; in a host, every module is handed `token: null`.
 *
 * Idempotent: a second call updates nothing and wraps nothing twice.
 */
export function installAuthorizedFetch(win, connection) {
  if (win.__velmFetchConnection) {
    win.__velmFetchConnection = connection;
    return;
  }
  const original = win.fetch.bind(win);
  win.__velmFetchConnection = connection;
  win.fetch = function velmAuthorizedFetch(input, init) {
    const current = win.__velmFetchConnection;
    const isRequest = typeof win.Request === 'function' && input instanceof win.Request;
    const url = isRequest ? input.url : input;
    const route = routeRequest(url, current, win.location.href);
    if (!route) return original(input, init);
    if (isRequest) {
      const request = new win.Request(route.url, input);
      if (route.authorize) request.headers.set('authorization', `Bearer ${current.token}`);
      return original(request, init);
    }
    const headers = new win.Headers(init && init.headers ? init.headers : undefined);
    if (route.authorize && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${current.token}`);
    }
    return original(route.url, { ...(init || {}), headers });
  };
}

/**
 * Hand links to the host instead of opening windows.
 *
 * A host may deny `window.open` outright (Electron does in Open Bot Code), so a link card's ↗
 * and the inspector's *Open page* would do nothing. Both call `window.open`, the card from wasm
 * through `web-sys` — which, like `fetch`, looks the property up on every call — so replacing
 * it here covers both. Answers `null`, which every caller already reads as "no window".
 */
export function installLinkHandoff(win, post) {
  win.open = function velmOpenLink(url) {
    if (isOpenableLink(url)) post('velm:open-link', { url: new URL(String(url)).href });
    return null;
  };
}

/** Where `installBoardHandoff` keeps its listener, so a second install replaces the first. */
const BOARD_HANDOFF = Symbol.for('velm.boardHandoff');

/**
 * Hand requests to open another board to the shell: a board tab cannot open a board itself.
 *
 * Two things in a board ask for another board, both through `search.js` `openBoardElsewhere`,
 * which raises a cancelable `velm:open-board` event on `window` with
 * `detail: {id, title, item, find}`: a hit on another board in the find bar's *All boards*
 * (`find.js`, with `item` and `find`), and the board an import has just made (`import.js`).
 * This takes the event — `preventDefault()`, which tells the raiser that the page's holder has
 * it — and posts `velm:open-board {id, title?, item?, find?}` to the shell, which opens the
 * board in a tab or brings its tab to the front (`docs/embed/protocol.md` §4). An event that is
 * already taken, or that names no usable board (`readBoardRequest`), is left alone, and the
 * raiser says so as it would if nobody were listening.
 *
 * Installing again replaces the earlier listener. Answers a function that removes it.
 */
export function installBoardHandoff(win, post) {
  if (typeof win[BOARD_HANDOFF] === 'function') win[BOARD_HANDOFF]();
  const take = (event) => {
    if (event.defaultPrevented) return;
    const request = readBoardRequest(event.detail);
    if (!request) return;
    event.preventDefault();
    const fields = { id: request.id };
    for (const key of ['title', 'item', 'find']) {
      if (request[key]) fields[key] = request[key];
    }
    post('velm:open-board', fields);
  };
  win.addEventListener('velm:open-board', take);
  const remove = () => {
    win.removeEventListener('velm:open-board', take);
    if (win[BOARD_HANDOFF] === remove) delete win[BOARD_HANDOFF];
  };
  win[BOARD_HANDOFF] = remove;
  return remove;
}

/**
 * A framed page's half of the handshake.
 *
 * Says `velm:hello` to the parent until `velm:init` arrives (repeated, because the parent's
 * listener may not be attached yet when this frame loads), then resolves with the connection.
 * Rejects with `{code: 'init-timeout'}` after `timeoutMs`.
 *
 * After that, `on(type, fn)` receives every later message from the parent — including a
 * repeated `velm:init`, which this function also applies to the connection itself before the
 * handlers see it.
 */
export function connectToHost({
  win = globalThis.window,
  page,
  board = null,
  timeoutMs = INIT_TIMEOUT_MS,
} = {}) {
  const ownOrigin = win.location.origin;
  const handlers = new Map();
  let connection = null;
  let settled = false;

  const post = (type, fields = {}) => {
    // ⚠ The own origin as the target, never `*`: if the parent has navigated to some other
    // origin, the browser drops this instead of delivering a board title to a stranger.
    try {
      win.parent.postMessage(envelope(type, fields), ownOrigin);
    } catch {
      /* a detached frame has nobody to tell */
    }
  };

  const on = (type, fn) => {
    if (!handlers.has(type)) handlers.set(type, new Set());
    handlers.get(type).add(fn);
    return () => handlers.get(type).delete(fn);
  };

  const ready = new Promise((resolve, reject) => {
    if (!ownOrigin || ownOrigin === 'null') {
      reject({ code: 'internal', message: 'This page has no origin of its own, so it cannot trust any host.' });
      return;
    }
    const hello = () => post('velm:hello', { page, board });
    const repeat = win.setInterval(() => {
      if (!settled) hello();
    }, HELLO_INTERVAL_MS);
    const timer = win.setTimeout(() => {
      if (settled) return;
      settled = true;
      win.clearInterval(repeat);
      reject({ code: 'init-timeout', message: 'The host app never answered.' });
    }, timeoutMs);

    win.addEventListener('message', (event) => {
      const data = readMessage(event, win.parent, ownOrigin);
      if (!data) return;
      if (data.type === 'velm:init') {
        const init = readInit(data, win.location.href);
        if (!init) {
          post('velm:error', { code: 'internal', message: 'velm:init carried no usable apiBase or token.' });
          return;
        }
        if (!connection) connection = createConnection(init);
        else updateConnection(connection, init);
        if (!settled) {
          settled = true;
          win.clearTimeout(timer);
          win.clearInterval(repeat);
          resolve({ connection, init });
        }
      }
      for (const fn of handlers.get(data.type) ?? []) {
        try {
          fn(data);
        } catch (error) {
          if (win.console) win.console.error('velm embed:', error);
        }
      }
    });
    hello();
  });

  return { ready, post, on, get connection() { return connection; } };
}
