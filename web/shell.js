// The library page's boot: the board list, the board tabs, and — inside a host application —
// the host's half of `docs/embed/protocol.md`.
//
// # One iframe per board tab
//
// Each open board is `index.html?embed=1&tab=1&board=<id>` in an iframe of its own: its own wasm
// instance, its own WebGPU device, its own undo history. Not one viewer swapped between boards:
// the wasm module is built `panic = "abort"`, so one board's crash poisons the module, and every
// per-board field a later change adds to the viewer would be one more thing a swap could leak
// from one board into the next. A tab speaks the same protocol to this page that this page
// speaks to its host — hello, init, ready, state, flush — so there is one handshake to get right.
//
// - **Hidden tabs keep their frame** (`visibility: hidden` and `inert`, never `display: none`,
//   which would size the canvas to nothing) and are told `velm:visibility {visible:false}`,
//   which stops their frame loop. Their sync keeps running.
// - At most four frames are kept live (two on a touch device, where memory is tight); the
//   least recently used tab with nothing unsaved loses its frame first and reloads when it is
//   next shown. A tab with unsaved edits never loses its frame.
// - The open tabs are kept in `sessionStorage` (`velm.tabs`: ids and titles, nothing secret), so
//   a reload of this page brings them back — without their undo history, which lives in memory.
//
// # Standalone
//
// The same page without a host: the library is `boards.js` as it always was, and boards open in
// tabs while the server is this page's own origin (a remote server's boards open in that
// server's own copy of the viewer — see `boards.js`). The theme follows the operating system.

import { mount } from './boards.js';
import { confirmAction, ensureActionsStyle } from './library-ui.js';
import {
  MAX_SAVE_BYTES,
  applyTheme,
  cleanFileName,
  cleanMimeType,
  connectToHost,
  envelope,
  installAuthorizedFetch,
  installLinkHandoff,
  isFramed,
  isOpenableLink,
  parseClock,
  parseLocale,
  parseTheme,
  readBoardRequest,
  readMessage,
  readOptions,
  sanitizeColors,
  sanitizeFont,
  systemTheme,
} from './embed.js';

export const TABS_KEY = 'velm.tabs';
export const THEME_KEY = 'velm.theme';
/** The most tabs kept open at once; more than this many boards is not a working set. */
export const MAX_TABS = 24;
/** How long a tab is given to say its edits reached the server. The host waits 7 s in all. */
export const TAB_FLUSH_MS = 5800;
/** How long closing a tab with unsaved edits waits for them before it goes anyway. */
export const CLOSE_FLUSH_MS = 3000;
/** A library older than this is asked again when it comes back to the front. */
const LIBRARY_STALE_MS = 5000;

const STYLE_ID = 'velm-shell-style';

// ── pure parts, for the tests ────────────────────────────────────────────────

/**
 * The address of a board tab. `item` and `find` (a search result: the item to show and the
 * words to find) and `debug` / `selftest` are passed through; nothing secret ever is.
 */
export function tabUrl(pageHref, id, extra = {}) {
  const url = new URL('./index.html', pageHref);
  url.search = '';
  url.searchParams.set('embed', '1');
  url.searchParams.set('tab', '1');
  url.searchParams.set('board', id);
  if (typeof extra.item === 'string' && extra.item) url.searchParams.set('item', extra.item);
  if (typeof extra.find === 'string' && extra.find) url.searchParams.set('find', extra.find);
  const page = new URL(pageHref);
  for (const name of ['debug', 'selftest']) {
    if (page.searchParams.has(name)) url.searchParams.set(name, page.searchParams.get(name) || '1');
  }
  return url.href;
}

/** A board id worth keeping: a non-empty string of sane length. */
function isBoardId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 256;
}

/**
 * What a request to open a board opens — the host's `velm:open-board`, or a board tab's (a hit
 * in its find bar's *All boards*, the board its import made): `{board: {id, title}, extra:
 * {item, find}, listed}`, or `null` when it names no usable board (`embed.js`
 * `readBoardRequest`, which also drops a malformed `item` or `find`).
 *
 * The title is the library's when the library lists the board — the asker's may be older —
 * else the request's, else the id. `listed: false` is a board the library has not shown yet,
 * such as one an import has just made: the caller asks the library again.
 */
export function boardOpenTarget(data, rows = []) {
  const request = readBoardRequest(data);
  if (!request) return null;
  const row = Array.isArray(rows) ? rows.find((board) => board && board.id === request.id) : null;
  return {
    board: { id: request.id, title: (row && row.title) || request.title || request.id },
    extra: { item: request.item, find: request.find },
    listed: Boolean(row),
  };
}

/**
 * What a board tab that is already open is told for a search hit on it (`velm:reveal`): the
 * item, and the hit's words when it has them, so its find bar shows them as a new tab's address
 * (`?find=&item=`) would. `null` when the hit names neither. The tab reads both again with its
 * address's rules (`find.js` `arrivalOf`).
 */
export function revealFor(extra) {
  if (!extra || typeof extra !== 'object') return null;
  const item = typeof extra.item === 'string' && extra.item ? extra.item : null;
  const find = typeof extra.find === 'string' && extra.find ? extra.find : null;
  if (!item && !find) return null;
  return { ...(item ? { item } : {}), ...(find ? { find } : {}) };
}

/** The saved tabs, validated: `{ tabs: [{id, title}], active: id | null }`. */
export function readSavedTabs(raw) {
  const empty = { tabs: [], active: null };
  if (typeof raw !== 'string' || !raw) return empty;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!value || typeof value !== 'object' || value.v !== 1 || !Array.isArray(value.tabs)) return empty;
  const tabs = [];
  const seen = new Set();
  for (const tab of value.tabs) {
    if (!tab || !isBoardId(tab.id) || seen.has(tab.id)) continue;
    seen.add(tab.id);
    tabs.push({ id: tab.id, title: typeof tab.title === 'string' && tab.title ? tab.title.slice(0, 500) : tab.id });
    if (tabs.length >= MAX_TABS) break;
  }
  const active = isBoardId(value.active) && seen.has(value.active) ? value.active : null;
  return { tabs, active };
}

/** The tabs as saved. */
export function writeSavedTabs(tabs, active) {
  return JSON.stringify({
    v: 1,
    tabs: tabs.map((tab) => ({ id: tab.id, title: tab.title })),
    active: active ?? null,
  });
}

/**
 * Which tabs lose their frame so at most `maxLive` stay: least recently used first, never the
 * tab in front, never one with unsaved edits (or one still loading, which may be about to have
 * some). Answers their ids.
 */
export function chooseEvictions(tabs, { maxLive, activeId }) {
  const live = tabs.filter((tab) => tab.live);
  let excess = live.length - maxLive;
  if (excess <= 0) return [];
  const candidates = live
    .filter((tab) => tab.id !== activeId && !tab.unsaved && tab.state !== 'loading')
    .sort((a, b) => a.lastUsed - b.lastUsed);
  const out = [];
  for (const tab of candidates) {
    if (excess <= 0) break;
    out.push(tab.id);
    excess -= 1;
  }
  return out;
}

/** What `velm:state` says about the tabs. */
export function describeState(tabs, activeId) {
  const front = activeId ? tabs.find((tab) => tab.id === activeId) : null;
  return {
    page: front ? 'board' : 'library',
    board: front ? { id: front.id, title: front.title } : null,
    tabs: tabs.map((tab) => ({ id: tab.id, title: tab.title, unsaved: Boolean(tab.unsaved) })),
    unsaved: tabs.some((tab) => tab.unsaved),
  };
}

/** Where focus goes when the tab at `index` closes: the one to its right, else its left. */
export function neighbourAfterClose(ids, index) {
  if (ids.length <= 1) return null;
  return index + 1 < ids.length ? ids[index + 1] : ids[index - 1];
}

// ── the live page ────────────────────────────────────────────────────────────

const SHELL_CSS = `
/* ── The board tabs (shell.js). Structural; tokens only — VH may restyle freely. ──
   With no board open none of this applies and the library page scrolls as it always has.
   With one open the page is the tabs over one panel area: the library (its own scroller) and
   the stage of board frames, both always laid out, the one behind made invisible. */
body.velm-tabbed {
  --velm-tabs-height: 38px;
  height: 100vh; height: 100dvh;
  overflow: hidden;
  display: flex; flex-direction: column;
}
.velm-tabs[hidden], .velm-stage[hidden] { display: none !important; }
body.velm-tabbed > .velm-panels { position: relative; flex: 1 1 auto; min-height: 0; }
body.velm-tabbed .velm-library { position: absolute; inset: 0; overflow: auto; overscroll-behavior: contain; }
body.velm-tabbed .velm-library > .velm-shell { min-height: 100%; }
.velm-library[data-behind], .velm-stage[data-behind] { visibility: hidden; }
.velm-tabs {
  flex: none;
  display: flex; align-items: flex-end; gap: 2px;
  height: var(--velm-tabs-height, 38px); box-sizing: border-box;
  padding: 0 var(--velm-space-2);
  padding-left: max(var(--velm-space-2), env(safe-area-inset-left));
  background: var(--velm-bg);
  box-shadow: inset 0 -1px 0 var(--velm-border);
  overflow-x: auto; overflow-y: hidden;
  scrollbar-width: none;
}
.velm-tabs::-webkit-scrollbar { display: none; }
.velm-tab {
  position: relative;
  flex: 0 1 200px; min-width: 96px; max-width: 220px;
  height: 32px;
  display: flex; align-items: center;
  border-radius: var(--velm-radius-sm) var(--velm-radius-sm) 0 0;
  color: var(--velm-text-muted);
}
.velm-tab--library { flex: none; min-width: 0; }
@media (hover: hover) { .velm-tab:not([data-active]):hover { background: var(--velm-hover); color: var(--velm-text); } }
.velm-tab[data-active] {
  background: var(--velm-surface);
  color: var(--velm-text);
  box-shadow: 0 0 0 1px var(--velm-border);
  clip-path: inset(-1px -1px 0 -1px);
}
.velm-tab-main {
  flex: 1 1 auto; min-width: 0; height: 100%;
  display: flex; align-items: center; gap: var(--velm-space-2);
  padding: 0 var(--velm-space-1) 0 var(--velm-space-3);
  border: 0; background: none; color: inherit;
  font: var(--velm-weight-medium) var(--velm-size-meta)/1 var(--velm-font-sans);
  text-align: left; cursor: default;
}
.velm-tab--library .velm-tab-main { padding-right: var(--velm-space-3); }
.velm-tab-main:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: -2px; border-radius: inherit; }
.velm-tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.velm-tab[data-state="failed"] .velm-tab-title { color: var(--velm-danger-text); }
.velm-tab[data-state="sleeping"] .velm-tab-title { font-weight: var(--velm-weight-regular); }
.velm-tab-dot {
  flex: none; width: 6px; height: 6px;
  border-radius: var(--velm-radius-pill);
  background: var(--velm-accent);
}
.velm-tab-dot[hidden] { display: none; }
.velm-tab-close {
  flex: none; width: 20px; height: 20px; margin-right: var(--velm-space-1);
  display: flex; align-items: center; justify-content: center;
  padding: 0; border: 0; border-radius: var(--velm-radius-xs);
  background: none; color: var(--velm-text-muted);
}
@media (hover: hover) { .velm-tab-close:hover { background: var(--velm-hover); color: var(--velm-text); } }
.velm-tab-close:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-stage { position: absolute; inset: 0; background: var(--velm-board); }
.velm-tab-frame {
  position: absolute; inset: 0;
  width: 100%; height: 100%;
  border: 0; display: block;
  background: var(--velm-board);
}
.velm-tab-frame[data-hidden] { visibility: hidden; }
`;

const CLOSE_ICON =
  '<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true" focusable="false">' +
  '<path d="M5 5l10 10M15 5L5 15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square"/></svg>';

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = SHELL_CSS;
  doc.head.append(style);
}

function sessionStore(win) {
  try {
    return win.sessionStorage;
  } catch {
    return null;
  }
}

function boot(win = window, doc = document) {
  const options = readOptions(win.location.search);
  const hosted = options.embed && isFramed(win);
  const origin = win.location.origin;
  const storage = sessionStore(win);
  ensureStyle(doc);
  ensureActionsStyle(doc);

  // ── the frame of the page ────────────────────────────────────────────
  // `boards.html` carries the wrappers; a page that predates them gets them here, because the
  // library's own box cannot be its scroller (its sidebar sticks within it — see SHELL_CSS).
  let panel = doc.getElementById('velm-library');
  const list = doc.querySelector('.velm-shell');
  if (!panel && list) {
    panel = doc.createElement('div');
    panel.id = 'velm-library';
    list.before(panel);
    panel.append(list);
  }
  if (panel) panel.classList.add('velm-library');
  let panels = doc.getElementById('velm-panels');
  if (!panels) {
    panels = doc.createElement('div');
    panels.id = 'velm-panels';
    if (panel) {
      panel.before(panels);
      panels.append(panel);
    } else doc.body.append(panels);
  }
  panels.classList.add('velm-panels');
  let strip = doc.getElementById('velm-tabs');
  if (!strip) {
    strip = doc.createElement('div');
    strip.id = 'velm-tabs';
    strip.hidden = true;
    doc.body.prepend(strip);
  }
  strip.className = 'velm-tabs';
  strip.setAttribute('role', 'tablist');
  strip.setAttribute('aria-label', 'Open boards');
  let stage = doc.getElementById('velm-stage');
  if (!stage) {
    stage = doc.createElement('div');
    stage.id = 'velm-stage';
    stage.hidden = true;
  }
  if (stage.parentNode !== panels) panels.append(stage);
  stage.className = 'velm-stage';

  // ── the look ─────────────────────────────────────────────────────────
  const look = {
    theme: parseTheme(doc.documentElement.getAttribute('data-velm-theme')) ?? 'light',
    colors: {},
    font: null,
    /** The host's 12/24-hour clock, or `null` to follow the language (`embed.js` `parseClock`). */
    clock: null,
    /** The host's language, or `null` to follow each tab's browser (`embed.js` `parseLocale`). */
    locale: null,
  };
  /** The look as a message carries it: `clock` and `locale` only when the host named them. */
  const lookFields = () => ({
    theme: look.theme,
    colors: look.colors,
    font: look.font,
    ...(look.clock ? { clock: look.clock } : {}),
    ...(look.locale ? { locale: look.locale } : {}),
  });
  const wearTheme = (next) => {
    look.theme = parseTheme(next.theme) ?? look.theme;
    look.colors = sanitizeColors(next.colors);
    look.font = sanitizeFont(next.font);
    look.clock = parseClock(next.clock);
    look.locale = parseLocale(next.locale);
    applyTheme(doc, win, look);
    try {
      if (storage) storage.setItem(THEME_KEY, look.theme);
    } catch {
      /* the theme still applied */
    }
    for (const tab of tabs) {
      if (tab.frame) post(tab, 'velm:set-theme', lookFields());
    }
  };

  // ── the tabs ─────────────────────────────────────────────────────────
  /** `{id, title, frame, live, state, unsaved, error, lastUsed, node, main, dot, visibleSent}` */
  const tabs = [];
  let active = null;
  let host = null;
  let library = null;
  let hostVisible = true;
  let restored = false;
  let lastLibrary = 0;
  let reportQueued = false;
  let readySent = false;
  let failedSinceReady = false;
  let flushSerial = 0;
  /** The connection the library last connected with, to tell a new port from a repeated init. */
  let connectionKey = '';
  /** Whether the host saves files itself (`files: "host"`), which the tabs are then told. */
  let hostFiles = false;
  /** A tab's `velm:save-file` on its way to the host: host-side id → `{tab, id}`. */
  const fileRelays = new Map();
  let fileSerial = 0;
  const flushWaiters = new Map();
  const maxLive = (() => {
    try {
      return win.matchMedia('(pointer: coarse)').matches ? 2 : 4;
    } catch {
      return 4;
    }
  })();

  const libraryTab = makeLibraryTab();

  function post(tab, type, fields = {}) {
    try {
      if (tab.frame && tab.frame.contentWindow) tab.frame.contentWindow.postMessage(envelope(type, fields), origin);
    } catch {
      /* a frame being torn down has nobody to tell */
    }
  }

  function connectionFor() {
    if (hosted && host && host.connection) return { token: host.connection.token, apiBase: host.connection.base };
    if (library) return { token: library.token, apiBase: library.server.base };
    return null;
  }

  function initFor(tab) {
    const connection = connectionFor();
    if (!connection) return null;
    return {
      token: connection.token ?? '',
      apiBase: connection.apiBase,
      ...lookFields(),
      title: tab.title,
      // Inside a host a link goes to the host (Electron refuses `window.open` there); with no
      // host above this page, the tab opens it itself — a popup this page opened on a
      // message would be one the browser's blocker is entitled to stop.
      links: hosted ? 'host' : 'window',
      files: hosted && hostFiles ? 'host' : 'page',
    };
  }

  function persist() {
    if (!storage) return;
    try {
      storage.setItem(TABS_KEY, writeSavedTabs(tabs, active));
    } catch {
      /* a forgotten tab list is not a failure */
    }
  }

  function report() {
    if (!hosted || !host || reportQueued) return;
    reportQueued = true;
    queueMicrotask(() => {
      reportQueued = false;
      host.post('velm:state', describeState(tabs, active));
    });
  }

  function makeLibraryTab() {
    const node = doc.createElement('div');
    node.className = 'velm-tab velm-tab--library';
    const main = doc.createElement('button');
    main.type = 'button';
    main.className = 'velm-tab-main';
    main.setAttribute('role', 'tab');
    main.id = 'velm-tab-library';
    if (panel) main.setAttribute('aria-controls', panel.id);
    const title = doc.createElement('span');
    title.className = 'velm-tab-title';
    title.textContent = 'Boards';
    main.append(title);
    main.addEventListener('click', () => activate(null));
    main.addEventListener('keydown', onTabKey);
    node.append(main);
    strip.append(node);
    return { node, main };
  }

  function drawTab(tab) {
    if (!tab.node) {
      const node = doc.createElement('div');
      node.className = 'velm-tab';
      const main = doc.createElement('button');
      main.type = 'button';
      main.className = 'velm-tab-main';
      main.setAttribute('role', 'tab');
      main.id = `velm-tab-${Math.random().toString(36).slice(2)}`;
      const title = doc.createElement('span');
      title.className = 'velm-tab-title';
      const dot = doc.createElement('span');
      dot.className = 'velm-tab-dot';
      dot.hidden = true;
      dot.setAttribute('aria-hidden', 'true');
      main.append(title, dot);
      const close = doc.createElement('button');
      close.type = 'button';
      close.className = 'velm-tab-close';
      close.tabIndex = -1;
      close.innerHTML = CLOSE_ICON;
      main.addEventListener('click', () => activate(tab.id));
      main.addEventListener('keydown', onTabKey);
      main.addEventListener('auxclick', (event) => {
        if (event.button === 1) {
          event.preventDefault();
          void closeTab(tab.id);
        }
      });
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        void closeTab(tab.id);
      });
      node.append(main, close);
      tab.node = node;
      tab.main = main;
      tab.titleNode = title;
      tab.dot = dot;
      tab.close = close;
    }
    tab.titleNode.textContent = tab.title;
    tab.main.title = tab.error ? `${tab.title} — ${tab.error.message || 'could not open'}` : tab.title;
    tab.close.title = `Close ${tab.title}`;
    tab.close.setAttribute('aria-label', `Close ${tab.title}`);
    tab.dot.hidden = !tab.unsaved;
    tab.dot.title = tab.unsaved ? 'Not saved yet' : '';
    tab.node.dataset.state = tab.live ? tab.state : 'sleeping';
  }

  function drawStrip() {
    const nodes = [libraryTab.node];
    for (const tab of tabs) {
      drawTab(tab);
      nodes.push(tab.node);
    }
    // Only when the order changed: moving a focused tab out and back in loses its focus.
    const same = strip.children.length === nodes.length && nodes.every((node, index) => strip.children[index] === node);
    if (!same) strip.replaceChildren(...nodes);
    const select = (main, on, controls) => {
      main.setAttribute('aria-selected', on ? 'true' : 'false');
      main.tabIndex = on ? 0 : -1;
      if (controls) main.setAttribute('aria-controls', controls);
    };
    select(libraryTab.main, active === null, panel ? panel.id : null);
    if (active === null) libraryTab.node.dataset.active = '';
    else delete libraryTab.node.dataset.active;
    for (const tab of tabs) {
      select(tab.main, tab.id === active, tab.frame ? tab.frame.id : null);
      if (tab.id === active) tab.node.dataset.active = '';
      else delete tab.node.dataset.active;
    }
    const tabbed = tabs.length > 0;
    strip.hidden = !tabbed;
    if (tabbed !== doc.body.classList.contains('velm-tabbed')) {
      // The library changes scroller — the page, or its own box under the tabs — and keeps
      // its place across the change.
      const page = doc.scrollingElement || doc.documentElement;
      const offset = tabbed ? page.scrollTop : panel ? panel.scrollTop : 0;
      doc.body.classList.toggle('velm-tabbed', tabbed);
      if (tabbed && panel) panel.scrollTop = offset;
      else if (!tabbed) page.scrollTop = offset;
    }
    if (active) {
      const tab = tabs.find((candidate) => candidate.id === active);
      if (tab && tab.node && typeof tab.node.scrollIntoView === 'function') {
        tab.node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }

  /** Arrow keys move between tabs (and bring the one reached to the front); Delete closes. */
  function onTabKey(event) {
    const order = [null, ...tabs.map((tab) => tab.id)];
    const at = order.indexOf(active);
    let next;
    if (event.key === 'ArrowRight') next = order[(at + 1) % order.length];
    else if (event.key === 'ArrowLeft') next = order[(at - 1 + order.length) % order.length];
    else if (event.key === 'Home') next = order[0];
    else if (event.key === 'End') next = order[order.length - 1];
    else if ((event.key === 'Delete' || event.key === 'Backspace') && active !== null) {
      event.preventDefault();
      void closeTab(active, { focusStrip: true });
      return;
    } else return;
    event.preventDefault();
    activate(next);
    const tab = next === null ? libraryTab : tabs.find((candidate) => candidate.id === next);
    if (tab && tab.main) tab.main.focus();
  }

  function createFrame(tab, extra = {}) {
    const frame = doc.createElement('iframe');
    frame.className = 'velm-tab-frame';
    frame.id = `velm-frame-${Math.random().toString(36).slice(2)}`;
    frame.title = tab.title;
    frame.setAttribute('role', 'tabpanel');
    frame.setAttribute('allow', 'webgpu; clipboard-read; clipboard-write; fullscreen');
    frame.dataset.hidden = '';
    frame.inert = true;
    frame.src = tabUrl(win.location.href, tab.id, extra);
    tab.frame = frame;
    tab.live = true;
    tab.state = 'loading';
    tab.unsaved = false;
    tab.error = null;
    tab.visibleSent = null;
    // A new frame reads its item from its address; a reveal kept for the old one is void.
    tab.reveal = null;
    stage.append(frame);
  }

  function dropFrame(tab) {
    if (!tab.frame) return;
    tab.frame.remove();
    tab.frame = null;
    tab.live = false;
    tab.state = 'sleeping';
    tab.unsaved = false;
    tab.visibleSent = null;
  }

  /** Show what is in front, hide the rest, and tell every board whether it is being looked at. */
  function arrange() {
    const looking = hostVisible && doc.visibilityState !== 'hidden';
    const boardInFront = active !== null;
    if (panel) {
      panel.toggleAttribute('data-behind', boardInFront);
      panel.inert = boardInFront;
    }
    stage.hidden = tabs.length === 0;
    stage.toggleAttribute('data-behind', !boardInFront);
    for (const tab of tabs) {
      if (!tab.frame) continue;
      const front = tab.id === active;
      if (front) {
        delete tab.frame.dataset.hidden;
        tab.frame.inert = false;
      } else {
        tab.frame.dataset.hidden = '';
        tab.frame.inert = true;
      }
      const visible = front && looking;
      if (tab.visibleSent !== visible && tab.state !== 'loading') {
        tab.visibleSent = visible;
        post(tab, 'velm:visibility', { visible });
      }
    }
  }

  function activate(id) {
    const tab = id === null ? null : tabs.find((candidate) => candidate.id === id);
    active = tab ? tab.id : null;
    if (tab) {
      tab.lastUsed = Date.now();
      if (!tab.frame) createFrame(tab);
      for (const doomed of chooseEvictions(tabs, { maxLive, activeId: active })) {
        dropFrame(tabs.find((candidate) => candidate.id === doomed));
      }
    } else if (library && Date.now() - lastLibrary > LIBRARY_STALE_MS) {
      void library.refresh();
    }
    drawStrip();
    arrange();
    persist();
    report();
  }

  function openTab(board, extra = {}) {
    if (!board || !isBoardId(board.id)) return;
    const existing = tabs.find((tab) => tab.id === board.id);
    if (existing) {
      if (board.title && board.title !== existing.title) existing.title = board.title;
      // A search hit on a board already open: a sleeping tab wakes with the item in its
      // address, a live one is told to show it — at once when it is ready, the moment it says
      // ready when it is still loading. (A failed tab has nothing to show it on.)
      // The hit's words go with it, so the tab's find bar shows them as a new tab's would.
      const reveal = revealFor(extra);
      if (!existing.frame) createFrame(existing, extra);
      else if (reveal) {
        if (existing.state === 'ready') post(existing, 'velm:reveal', reveal);
        else if (existing.state === 'loading') existing.reveal = reveal;
      }
      activate(existing.id);
      return;
    }
    if (tabs.length >= MAX_TABS) {
      // The oldest tab with nothing unsaved makes room; a tab is not a place to keep work.
      const spare = tabs.filter((tab) => !tab.unsaved && tab.id !== active).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (spare) removeTab(spare);
    }
    const tab = {
      id: board.id,
      title: board.title || board.id,
      frame: null,
      live: false,
      state: 'sleeping',
      unsaved: false,
      error: null,
      lastUsed: Date.now(),
      node: null,
      visibleSent: null,
      reveal: null,
    };
    const at = active ? tabs.findIndex((candidate) => candidate.id === active) + 1 : tabs.length;
    tabs.splice(at, 0, tab);
    createFrame(tab, extra);
    activate(tab.id);
  }

  /**
   * Open a board somebody asked for — the host, or a board tab — as a library hit opens one: a
   * new tab with `item` and `find` in its address, or its open tab brought to the front and
   * told to show `item`. A board the library has not listed yet (an import just made it) is
   * listed by asking the library again.
   */
  function openRequested(data) {
    const target = boardOpenTarget(data, library ? library.boards : []);
    if (!target) return;
    openTab(target.board, target.extra);
    if (!target.listed && library) void library.refresh();
  }

  function removeTab(tab) {
    dropFrame(tab);
    const index = tabs.indexOf(tab);
    if (index >= 0) tabs.splice(index, 1);
  }

  /** Ask one tab to push everything; resolves `true` when something is still unsaved. */
  function flushTab(tab, limitMs) {
    if (!tab.frame || tab.state !== 'ready') return Promise.resolve(false);
    flushSerial += 1;
    const id = `tab-${flushSerial}`;
    return new Promise((resolve) => {
      const timer = win.setTimeout(() => {
        flushWaiters.delete(id);
        // No answer in time: the tab may be wedged mid-frame. Unsaved, to be safe.
        resolve(true);
      }, limitMs);
      flushWaiters.set(id, (unsaved) => {
        win.clearTimeout(timer);
        flushWaiters.delete(id);
        resolve(Boolean(unsaved));
      });
      post(tab, 'velm:flush', { id });
    });
  }

  async function flushAll() {
    const answers = await Promise.all(tabs.map((tab) => flushTab(tab, TAB_FLUSH_MS)));
    return answers.some(Boolean);
  }

  async function closeTab(id, { focusStrip = false, flush = true } = {}) {
    const index = tabs.findIndex((candidate) => candidate.id === id);
    if (index < 0) return;
    const tab = tabs[index];
    // A second click while the first is still pushing is the same close.
    if (tab.closing) return;
    tab.closing = true;
    // ⚠ Pushed first when it holds edits the server has not acknowledged. Removing the frame
    // also fires its `pagehide` flush, but that is a last resort the browser may cut short —
    // and edits the server never took live nowhere else, so a close that would lose them asks.
    if (flush && tab.unsaved && (await flushTab(tab, CLOSE_FLUSH_MS))) {
      const sure = await confirmAction({
        doc,
        title: `Close “${tab.title}”?`,
        detail:
          'Some changes on this board have not been saved yet — the board could not reach ' +
          'where its boards are kept. If you close it now, those changes are lost.',
        confirm: 'Close anyway',
        danger: true,
      });
      if (!sure || !tabs.includes(tab)) {
        tab.closing = false;
        return;
      }
    }
    const ids = tabs.map((candidate) => candidate.id);
    const next = active === id ? neighbourAfterClose(ids, ids.indexOf(id)) : active;
    removeTab(tab);
    activate(next ?? null);
    if (focusStrip) {
      const target = next ? tabs.find((candidate) => candidate.id === next) : libraryTab;
      if (target && target.main) target.main.focus();
    }
  }

  // ── messages from the board tabs ─────────────────────────────────────
  win.addEventListener('message', (event) => {
    const tab = tabs.find((candidate) => candidate.frame && candidate.frame.contentWindow === event.source);
    if (!tab) return;
    const data = readMessage(event, tab.frame.contentWindow, origin);
    if (!data) return;
    switch (data.type) {
      case 'velm:hello': {
        const init = initFor(tab);
        if (init) post(tab, 'velm:init', init);
        break;
      }
      case 'velm:ready':
        tab.state = 'ready';
        tab.error = null;
        tab.visibleSent = null;
        drawTab(tab);
        arrange();
        if (tab.reveal) {
          post(tab, 'velm:reveal', tab.reveal);
          tab.reveal = null;
        }
        break;
      case 'velm:error': {
        const code = typeof data.code === 'string' ? data.code : 'internal';
        const message = typeof data.message === 'string' ? data.message : '';
        tab.state = 'failed';
        tab.error = { code, message };
        drawTab(tab);
        // One board failing is not the library failing: the tab shows its own explanation.
        if (hosted && host) host.post('velm:error', { code, message, fatal: false });
        break;
      }
      case 'velm:state':
        if (typeof data.unsaved === 'boolean' && data.unsaved !== tab.unsaved) {
          tab.unsaved = data.unsaved;
          drawTab(tab);
          persist();
          report();
        }
        break;
      case 'velm:flushed': {
        const waiter = flushWaiters.get(data.id);
        if (waiter) waiter(data.unsaved);
        break;
      }
      case 'velm:open-link':
        if (!isOpenableLink(data.url)) break;
        if (hosted && host) host.post('velm:open-link', { url: String(data.url) });
        else win.open(String(data.url), '_blank', 'noopener,noreferrer');
        break;
      case 'velm:show-library':
        activate(null);
        break;
      case 'velm:open-board':
        // A board tab cannot open another board itself (`embed.js` `installBoardHandoff`).
        openRequested(data);
        break;
      case 'velm:save-file': {
        // Only to a host that said it saves files; the tab was told the same, so anything
        // else is a tab that should not have asked. The host gets its own id, so two tabs'
        // saves can never answer each other.
        if (!hosted || !host || !hostFiles) break;
        if (typeof data.id !== 'string' || !(data.bytes instanceof ArrayBuffer)) break;
        if (data.bytes.byteLength > MAX_SAVE_BYTES) break;
        fileSerial += 1;
        const id = `file-${fileSerial}`;
        fileRelays.set(id, { tab, id: data.id });
        host.post('velm:save-file', { id, name: cleanFileName(data.name), mime: cleanMimeType(data.mime), bytes: data.bytes });
        break;
      }
      default:
        // Anything else a tab says is for a module mounted beside the shell (VP-VIEW's
        // shell-extras.js: presentation, settings), as a window event. It has already passed
        // `readMessage`: the protocol's envelope, from this tab's own frame, on this origin.
        win.dispatchEvent(new win.CustomEvent('velm:tab-message', { detail: { tab: tab.id, data } }));
        break;
    }
  });

  doc.addEventListener('visibilitychange', () => {
    arrange();
    if (doc.visibilityState === 'visible' && active === null && library) void library.refresh();
  });

  // ── the library ──────────────────────────────────────────────────────
  const hooks = {
    onOpenBoard: (board, extra) => openTab(board, extra),
    onLibrary: (current) => {
      lastLibrary = Date.now();
      // Titles follow the library: a board renamed on the Mac is renamed in its tab too.
      let changed = false;
      for (const tab of tabs) {
        const row = current.boards.find((board) => board.id === tab.id);
        if (row && row.title && row.title !== tab.title) {
          tab.title = row.title;
          if (tab.frame) {
            tab.frame.title = row.title;
            const init = initFor(tab);
            if (init) post(tab, 'velm:init', init);
          }
          changed = true;
        }
      }
      if (!restored) {
        restored = true;
        restoreTabs(current);
      } else if (changed) {
        drawStrip();
        persist();
        report();
      }
      if (hosted && host && (!readySent || failedSinceReady)) {
        readySent = true;
        failedSinceReady = false;
        host.post('velm:ready', { page: 'library' });
        report();
      }
    },
    onFailed: ({ code, message }) => {
      failedSinceReady = true;
      if (hosted && host) host.post('velm:error', { code, message, fatal: true });
    },
    onRenamed: (id, title) => {
      const tab = tabs.find((candidate) => candidate.id === id);
      if (!tab) return;
      tab.title = title;
      if (tab.frame) {
        tab.frame.title = title;
        const init = initFor(tab);
        if (init) post(tab, 'velm:init', init);
      }
      drawStrip();
      persist();
      report();
    },
    onPurged: (ids) => {
      // A board deleted for good cannot be opened again; its tab goes with it. Nothing to push:
      // the server will refuse anything sent to it now.
      for (const id of ids) {
        const tab = tabs.find((candidate) => candidate.id === id);
        if (tab) void closeTab(id, { flush: false });
      }
    },
  };

  function restoreTabs(current) {
    // A library on another server opens boards in that server's own viewer, never in tabs.
    if (!library || !library.inTabs) return;
    const saved = readSavedTabs(storage ? safeGet(storage, TABS_KEY) : null);
    const known = new Map(current.boards.filter((board) => !board.trashed).map((board) => [board.id, board]));
    for (const entry of saved.tabs) {
      const row = known.get(entry.id);
      if (!row || tabs.some((tab) => tab.id === entry.id)) continue;
      tabs.push({
        id: entry.id,
        title: row.title || entry.title,
        frame: null,
        live: false,
        state: 'sleeping',
        unsaved: false,
        error: null,
        lastUsed: 0,
        node: null,
        visibleSent: null,
      });
    }
    const wanted = options.board && isBoardId(options.board) ? options.board : null;
    if (wanted) {
      const row = current.boards.find((board) => board.id === wanted);
      openTab({ id: wanted, title: row ? row.title : wanted });
      return;
    }
    if (saved.active && tabs.some((tab) => tab.id === saved.active)) activate(saved.active);
    else activate(null);
  }

  function startLibrary(embed) {
    library = mount({ embed, hooks });
    return library;
  }

  // ── the host ─────────────────────────────────────────────────────────
  if (hosted) {
    host = connectToHost({ win, page: 'library', board: options.board });
    host.ready.then(
      ({ connection, init }) => {
        installAuthorizedFetch(win, connection);
        installLinkHandoff(win, host.post);
        wearTheme(init);
        hostFiles = init.files === 'host';
        connectionKey = `${connection.base}\n${connection.token ?? ''}`;
        startLibrary({ apiBase: connection.bootBase });
        host.on('velm:init', (data) => {
          // The host answers every hello, so the same init can arrive more than once. Only a new
          // port or token (velmd restarted) — or a library that never connected — is worth
          // asking the server again for; `embed.js` has already moved the connection itself.
          if (parseTheme(data.theme)) wearTheme(data);
          hostFiles = data.files === 'host';
          const key = `${host.connection.base}\n${host.connection.token ?? ''}`;
          const moved = key !== connectionKey;
          connectionKey = key;
          if (!moved && !failedSinceReady) return;
          for (const tab of tabs) {
            if (!tab.frame) continue;
            const next = initFor(tab);
            if (next) post(tab, 'velm:init', next);
          }
          if (library) {
            if (readySent && !failedSinceReady) void library.refresh();
            else void library.connect();
          }
        });
        host.on('velm:set-theme', (data) => {
          if (parseTheme(data.theme)) wearTheme(data);
        });
        host.on('velm:open-board', (data) => openRequested(data));
        host.on('velm:new-board', async (data) => {
          if (!library) return;
          const made = await library.createBoard(typeof data.title === 'string' ? data.title : '');
          if (made.error) {
            host.post('velm:error', { code: 'internal', message: made.error, fatal: false });
            return;
          }
          openTab(made);
          void library.refresh();
        });
        host.on('velm:show-library', () => activate(null));
        host.on('velm:file-saved', (data) => {
          const relay = fileRelays.get(data.id);
          if (!relay) return;
          fileRelays.delete(data.id);
          // The host's reason travels with a failed save, one line of it (QA-2): the tab says it.
          const error = typeof data.error === 'string' ? data.error.trim().slice(0, 300) : '';
          post(relay.tab, 'velm:file-saved', { id: relay.id, saved: data.saved === true, ...(error ? { error } : {}) });
        });
        host.on('velm:visibility', (data) => {
          hostVisible = data.visible !== false;
          arrange();
          if (hostVisible && active === null && library) void library.refresh();
        });
        host.on('velm:flush', (data) => {
          void flushAll().then((unsaved) => host.post('velm:flushed', { id: data.id, unsaved }));
        });
      },
      (refusal) => {
        const message = (refusal && refusal.message) || 'The host app did not answer.';
        const code = (refusal && refusal.code) || 'init-timeout';
        const sub = doc.getElementById('velm-sub');
        if (sub) sub.textContent = message;
        host.post('velm:error', { code, message, fatal: true });
      },
    );
  } else {
    // A page with nobody to ask: `?theme=` if given, the machine's otherwise, and following the
    // machine live.
    const wanted = parseTheme(options.theme);
    wearTheme({ theme: wanted ?? systemTheme(win) });
    if (!wanted && typeof win.matchMedia === 'function') {
      try {
        win.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
          wearTheme({ theme: systemTheme(win), colors: look.colors, font: look.font, clock: look.clock, locale: look.locale });
        });
      } catch {
        /* an old engine with no listener: the first theme stands */
      }
    }
    startLibrary(null);
  }

  drawStrip();
  arrange();
  // VP-VIEW's palette, presentation and settings beside the shell, when that module is in this
  // build. It reads `window.velmShell`, which is set once this function has returned.
  import('./shell-extras.js')
    .then((extras) => {
      if (typeof extras.mountShellExtras === 'function') extras.mountShellExtras(win, doc);
    })
    .catch(() => {});

  return {
    get tabs() {
      return tabs.map((tab) => ({ id: tab.id, title: tab.title, live: tab.live, state: tab.state, unsaved: tab.unsaved }));
    },
    get active() {
      return active;
    },
    get library() {
      return library;
    },
    openTab,
    closeTab,
    activate,
    flushAll,
    /** The host connection, or `null` standalone. */
    get host() {
      return host;
    },
    get hosted() {
      return hosted;
    },
    /** A message to one board tab, in the protocol's envelope; nothing if it is not loaded. */
    postToTab: (id, type, fields) => {
      const tab = tabs.find((candidate) => candidate.id === id);
      if (tab && tab.frame) post(tab, type, fields);
    },
  };
}

function safeGet(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

// Nothing runs on import in Node (the tests import the pure parts above); in a page it boots.
if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById('velm-boards')) {
  window.velmShell = boot(window, document);
}
