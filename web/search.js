// Searching inside every board: the client half of `GET /api/v1/search`.
//
// `crates/velmd/src/search.rs` runs the find bar's own search (`vellum-search`, the same index
// and the same two passes as `crates/vellum-web/src/find.rs`) over every board the caller may
// open and answers the best hits first. This file asks it and draws the answer. Two callers:
//
//   - the library (`boards.js`, VA): its search field finds words *inside* boards, as the
//     desktop's picker does, and a hit opens the board on the item:
//
//         const answer = await searchBoards({ base, token, query });
//         renderMatches(list, answer.results, {
//           query, onOpen: (hit) => openBoard({ id: hit.board, title: hit.title },
//                                             { item: hit.item, find: query }) });
//
//   - `find.js`'s "All boards" scope, inside a board.
//
// A hit names its item by **document id** (`42@7`), which is stable across loads, so a board
// opened at `?board=<id>&item=<id>&find=<q>` lands on it: `viewer.js` reveals the item and
// `find.js` opens its bar on the query. From inside a board, `openBoardElsewhere` asks whoever
// holds the page to open another board (a cancelable `velm:open-board` event on `window`), and a
// standalone page that nobody answered goes there itself.
//
// Rules the rest of `web/` keeps: board text — titles, frame names, a card's words — is only
// ever written with `textContent`; colours are `var(--velm-*)` from `tokens.css`; and in a host
// the token is `null`, because `embed.js` authorises every request under the API base itself,
// so no `?token=` is ever put in a URL here.

export const SEARCH_LIMIT = 50;
/** The server's own bound (`search.rs` `MAX_QUERY_CHARS`): a longer query is refused there. */
export const MAX_QUERY_CHARS = 256;

const STYLE_ID = 'velm-search-style';

const CSS = `
/* The results of a search across boards: one group per board, a row per hit. Every value is a
   token from tokens.css; the classes are structural and VH may restyle them freely. */
.velm-search-group { display: flex; flex-direction: column; gap: 2px; }
.velm-search-group + .velm-search-group { margin-top: var(--velm-space-2); }
.velm-search-board {
  /* A board's name is a name: its own case, semibold, under the section's caps caption rather
     than a second caps caption competing with it. */
  display: flex; align-items: baseline; gap: var(--velm-space-2);
  padding: var(--velm-space-2) var(--velm-space-3) 2px;
  color: var(--velm-text-secondary);
  font-size: var(--velm-size-meta);
  font-weight: var(--velm-weight-semibold);
}
.velm-search-board-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.velm-search-board-here {
  flex: none; font-weight: var(--velm-weight-medium); text-transform: none; letter-spacing: 0;
  color: var(--velm-accent-text);
}
.velm-search-hit {
  display: flex; flex-direction: column; align-items: stretch; gap: 1px;
  width: 100%; box-sizing: border-box;
  padding: var(--velm-space-2) var(--velm-space-3);
  border: 0; border-radius: var(--velm-radius-sm);
  background: none; color: var(--velm-text);
  font: inherit; text-align: left; cursor: default;
}
@media (hover: hover) { .velm-search-hit:hover { background: var(--velm-hover); } }
.velm-search-hit[aria-current="true"] { background: var(--velm-selected); }
.velm-search-hit:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-search-where {
  color: var(--velm-text-muted); font-size: var(--velm-size-meta);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.velm-search-excerpt {
  overflow: hidden; text-overflow: ellipsis;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}
`;

/** Put this file's stylesheet on the page. `renderMatches` calls it. */
export function ensureSearchStyle(doc) {
  if (!doc || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).append(style);
}

/** A refusal from the search, with the HTTP status when there was one. */
export class SearchError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'SearchError';
    this.status = status;
  }
}

/** A document id as the server writes one: `counter@peer`, both decimal. */
export const ITEM_ID = /^\d+@\d+$/;

const text = (value, fallback = '') => (typeof value === 'string' ? value : fallback);
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Clip to `limit` code points, never through a surrogate pair. */
function clip(value, limit) {
  const points = Array.from(value);
  return points.length <= limit ? value : `${points.slice(0, limit).join('')}…`;
}

/**
 * The server's answer, validated. Every field crossed a network boundary, so a hit without a
 * board id or a usable item id is dropped rather than drawn as a row that cannot open anything.
 * Answers `null` for something that is not a search answer at all.
 */
export function parseSearch(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.results)) return null;
  const results = [];
  for (const hit of raw.results) {
    if (!hit || typeof hit !== 'object') continue;
    const board = text(hit.board).trim();
    const item = text(hit.item).trim();
    if (!board || !ITEM_ID.test(item)) continue;
    const [x, y, w, h] = [finite(hit.x), finite(hit.y), finite(hit.w), finite(hit.h)];
    results.push({
      board,
      title: text(hit.title).trim() || 'Untitled board',
      item,
      kind: text(hit.kind),
      where: text(hit.where),
      excerpt: clip(text(hit.excerpt), 300),
      frame: typeof hit.frame === 'string' && hit.frame ? hit.frame : null,
      rect: x !== null && y !== null && w !== null && h !== null ? { x, y, w, h } : null,
    });
  }
  const searched = Number(raw.searched);
  return {
    results,
    searched: Number.isFinite(searched) && searched >= 0 ? Math.floor(searched) : 0,
    // Strictly `true`: a missing key is an older server, not an incomplete answer.
    partial: raw.partial === true,
  };
}

/**
 * `GET /api/v1/search` for `query`, under `base` (the API base, ending in `/`).
 *
 * ⚠ `encodeURIComponent`, not `URLSearchParams`: the latter writes a space as `+`, and `velmd`
 * reads `+` as a literal plus everywhere but this one parameter (`serve::percent_decode`). `%20`
 * means a space to every reader, so the query cannot depend on which one it meets.
 */
export function searchUrl(base, query, limit = SEARCH_LIMIT) {
  // A base without its last slash would lose its last path segment to `new URL`.
  const url = new URL('api/v1/search', String(base).endsWith('/') ? base : `${base}/`);
  const count = Math.max(1, Math.min(200, Math.floor(limit) || SEARCH_LIMIT));
  url.search = `?q=${encodeURIComponent(query)}&limit=${count}`;
  return url.href;
}

/** The sentence for a status the search answered with instead of results. */
export function searchFailure(status) {
  if (status === 401 || status === 403) return 'This server did not accept the sign-in, so nothing was searched.';
  if (status === 404 || status === 405) return 'This server cannot search inside boards yet.';
  if (status === 400) return 'That search was not one the server could run.';
  return `The search did not answer (HTTP ${status}).`;
}

/**
 * Search every board. Answers `{ results, searched, partial }`; throws a `SearchError`.
 *
 * `base` is the API base (`/` on the page's own server, the host's API base in a host). `token`
 * is sent as a header and only when there is one — in a host it is `null` and `embed.js`
 * authorises the request. `fetch` is for a test; by default the page's own, looked up on every
 * call because `embed.js` replaces it after this module has loaded.
 */
export async function searchBoards({ base, token = null, query, limit = SEARCH_LIMIT, fetch: fetchImpl, signal } = {}) {
  const words = text(query).trim();
  if (!words) return { results: [], searched: 0, partial: false };
  if (Array.from(words).length > MAX_QUERY_CHARS) {
    throw new SearchError(`A search is at most ${MAX_QUERY_CHARS} characters.`);
  }
  if (!base) throw new SearchError('There is no server to search.');
  const init = { method: 'GET', cache: 'no-store', signal };
  if (token) init.headers = { Authorization: `Bearer ${token}` };
  let response;
  try {
    response = await (fetchImpl ? fetchImpl(searchUrl(base, words, limit), init)
      : globalThis.fetch(searchUrl(base, words, limit), init));
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    throw new SearchError('The server could not be reached, so nothing was searched.');
  }
  if (!response.ok) throw new SearchError(searchFailure(response.status), response.status);
  let raw;
  try {
    raw = await response.json();
  } catch {
    throw new SearchError('The search answered with something this page cannot read.');
  }
  const answer = parseSearch(raw);
  if (!answer) throw new SearchError('The search answered with something this page cannot read.');
  return answer;
}

/** The hits grouped by board, boards in the order of their best hit, hits in server order. */
export function groupByBoard(results) {
  const groups = new Map();
  for (const hit of results) {
    if (!groups.has(hit.board)) groups.set(hit.board, { board: hit.board, title: hit.title, matches: [] });
    groups.get(hit.board).matches.push(hit);
  }
  return [...groups.values()];
}

/** "12 matches in 3 boards", for a count beside the field. */
export function matchesSentence(results) {
  if (!results.length) return 'No matches';
  const boards = new Set(results.map((hit) => hit.board)).size;
  const matches = results.length === 1 ? '1 match' : `${results.length} matches`;
  return boards === 1 ? `${matches} in 1 board` : `${matches} in ${boards} boards`;
}

/** What to say under a partial answer: some boards were still being read. */
export function partialSearchSentence(searched) {
  const boards = searched > 0 ? `${searched.toLocaleString()} boards were searched` : 'Not every board was searched';
  return `${boards} so far; the rest are still being read. Search again in a moment for everything.`;
}

/**
 * The address that opens a board on one item, for a page that is not in a host (in a host the
 * board opens in a tab instead — `velm:open-board`). Keeps a `token` only when one is given,
 * which is the standalone page's own `?token=` link.
 */
export function boardLink({ href, board, item = null, find = null, token = null, page = 'index.html' }) {
  const url = new URL(page, href);
  url.search = '';
  url.searchParams.set('board', board);
  if (item) url.searchParams.set('item', item);
  if (find) url.searchParams.set('find', find);
  if (token) url.searchParams.set('token', token);
  return url.href;
}

/** Whether this page is inside a frame — a board tab in the shell, or Velm inside a host. */
export function isFramed(win) {
  try {
    return win.self !== win.top;
  } catch {
    // A cross-origin parent: framed, by definition.
    return true;
  }
}

/**
 * Open another board on one item: a cancelable `velm:open-board` event on `window` first,
 * `detail: { id, title, item, find }`, which the page that holds this board answers (in the
 * shell, `viewer.js` hands it to the shell, which opens or fronts the board's tab). A page that
 * is not in a frame and that nobody answered goes there itself. Answers `'host'` (taken),
 * `'navigated'`, or `'unanswered'` (a frame nobody answered: the caller says so).
 */
export function openBoardElsewhere(win, detail, { token = null } = {}) {
  const event = new win.CustomEvent('velm:open-board', { cancelable: true, detail });
  if (!win.dispatchEvent(event)) return 'host';
  if (isFramed(win)) return 'unanswered';
  win.location.assign(boardLink({ href: win.location.href, board: detail.id, item: detail.item, find: detail.find, token }));
  return 'navigated';
}

/**
 * Draw `results` into `list`: a heading per board, a button per hit. Answers the buttons, in
 * order, for a caller that moves through them with the arrow keys.
 *
 * `onOpen(hit)` runs on a press. `currentBoard` marks that board's heading "This board".
 */
export function renderMatches(list, results, { doc = list.ownerDocument, onOpen = null, currentBoard = null } = {}) {
  ensureSearchStyle(doc);
  // Emptied by `textContent`: never `innerHTML`, on a path that is about to write board text.
  list.textContent = '';
  const buttons = [];
  for (const group of groupByBoard(results)) {
    const section = doc.createElement('div');
    section.className = 'velm-search-group';
    section.setAttribute('role', 'group');
    const heading = doc.createElement('div');
    heading.className = 'velm-search-board';
    const name = doc.createElement('span');
    name.className = 'velm-search-board-name';
    name.textContent = group.title;
    heading.append(name);
    if (currentBoard && group.board === currentBoard) {
      const here = doc.createElement('span');
      here.className = 'velm-search-board-here';
      here.textContent = 'This board';
      heading.append(here);
    }
    section.setAttribute('aria-label', group.title);
    section.append(heading);
    for (const hit of group.matches) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'velm-search-hit';
      button.setAttribute('aria-current', 'false');
      const where = doc.createElement('span');
      where.className = 'velm-search-where';
      where.textContent = hit.where;
      const excerpt = doc.createElement('span');
      excerpt.className = 'velm-search-excerpt';
      excerpt.textContent = hit.excerpt;
      button.append(where, excerpt);
      button.setAttribute('aria-label', [hit.excerpt, hit.where, group.title].filter(Boolean).join(', '));
      if (typeof onOpen === 'function') button.addEventListener('click', () => onOpen(hit));
      section.append(button);
      buttons.push(button);
    }
    list.append(section);
  }
  return buttons;
}
