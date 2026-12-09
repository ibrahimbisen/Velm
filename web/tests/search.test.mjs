// `web/search.js` under `node --test`: the server's answer validated, the address it asks (a
// space as `%20`, never `+`, which `velmd` reads as a plus everywhere else), the token as a header
// and never in a URL, the rows drawn with `textContent` only, and the way one board opens another.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_QUERY_CHARS,
  SearchError,
  boardLink,
  groupByBoard,
  isFramed,
  matchesSentence,
  openBoardElsewhere,
  parseSearch,
  partialSearchSentence,
  renderMatches,
  searchBoards,
  searchUrl,
} from '../search.js';

const BASE = 'http://127.0.0.1:7878/';

const hit = (board, item, extra = {}) => ({
  board, title: `Board ${board}`, item, kind: 'sticky', where: 'Sticky note', excerpt: 'oil pump', frame: null,
  x: 1, y: 2, w: 3, h: 4, ...extra,
});

test('the answer is validated: a hit that could not open anything is dropped', () => {
  const answer = parseSearch({
    results: [
      hit('b1', '42@7', { frame: 'Engine bay' }),
      hit('b1', 'not-an-id'),
      hit('', '1@1'),
      { ...hit('b2', '3@1'), title: '  ', x: null },
      null,
      { ...hit('b3', '9@2'), excerpt: 'é'.repeat(400) },
    ],
    searched: 12.7,
    partial: 'yes',
  });
  assert.equal(answer.results.length, 3);
  assert.deepEqual(answer.results[0], {
    board: 'b1', title: 'Board b1', item: '42@7', kind: 'sticky', where: 'Sticky note', excerpt: 'oil pump',
    frame: 'Engine bay', rect: { x: 1, y: 2, w: 3, h: 4 },
  });
  assert.equal(answer.results[1].title, 'Untitled board');
  assert.equal(answer.results[1].rect, null, 'a connector has no rectangle');
  assert.equal(Array.from(answer.results[2].excerpt).length, 301, '300 characters and an ellipsis');
  assert.equal(answer.searched, 12);
  assert.equal(answer.partial, false, 'only a real true is partial');
  assert.equal(parseSearch({ hits: [] }), null);
});

test('the address: a space is %20, a plus is %2B, the limit is the server’s, the base keeps its path', () => {
  assert.equal(searchUrl(BASE, 'oil pump'), `${BASE}api/v1/search?q=oil%20pump&limit=50`);
  assert.equal(searchUrl(BASE, 'C++ & more', 500), `${BASE}api/v1/search?q=C%2B%2B%20%26%20more&limit=200`);
  assert.equal(searchUrl(BASE, 'x', 0), `${BASE}api/v1/search?q=x&limit=50`);
  assert.equal(searchUrl('http://host/velm', 'x', 3), 'http://host/velm/api/v1/search?q=x&limit=3');
});

function fakeFetch(answer) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    return typeof answer === 'function' ? answer(url, init) : answer;
  };
  return { requests, fetch };
}

test('a search sends the token as a header, only when there is one, and never in the address', async () => {
  const server = fakeFetch(() => new Response(JSON.stringify({ results: [hit('b1', '42@7')], searched: 3, partial: false })));
  const answer = await searchBoards({ base: BASE, token: 's3cret', query: '  pump ', fetch: server.fetch });
  assert.equal(answer.results.length, 1);
  assert.equal(answer.searched, 3);
  await searchBoards({ base: BASE, token: null, query: 'pump', fetch: server.fetch });
  assert.equal(server.requests[0].init.headers.Authorization, 'Bearer s3cret');
  assert.equal(server.requests[1].init.headers, undefined);
  assert.equal(server.requests[0].url, `${BASE}api/v1/search?q=pump&limit=50`);
  assert.ok(server.requests.every((request) => !request.url.includes('token')));
});

test('nothing is asked for an empty query, and a query past the server’s bound is refused here', async () => {
  const server = fakeFetch(new Response('{}'));
  assert.deepEqual(await searchBoards({ base: BASE, query: '   ', fetch: server.fetch }), { results: [], searched: 0, partial: false });
  await assert.rejects(searchBoards({ base: BASE, query: 'x'.repeat(MAX_QUERY_CHARS + 1), fetch: server.fetch }), SearchError);
  assert.equal(server.requests.length, 0);
});

test('every failure is a sentence, and an abort stays an abort', async () => {
  const refused = fakeFetch(new Response('no', { status: 404 }));
  await assert.rejects(searchBoards({ base: BASE, query: 'pump', fetch: refused.fetch }), (error) => {
    assert.ok(error instanceof SearchError);
    assert.equal(error.status, 404);
    assert.match(error.message, /cannot search inside boards yet/);
    return true;
  });
  const signin = fakeFetch(new Response('no', { status: 401 }));
  await assert.rejects(searchBoards({ base: BASE, query: 'pump', fetch: signin.fetch }), /sign-in/);
  const down = { fetch: async () => { throw new TypeError('Failed to fetch'); } };
  await assert.rejects(searchBoards({ base: BASE, query: 'pump', fetch: down.fetch }), /could not be reached/);
  const junk = fakeFetch(new Response('<html>'));
  await assert.rejects(searchBoards({ base: BASE, query: 'pump', fetch: junk.fetch }), /cannot read/);
  const aborted = { fetch: async () => { throw new DOMException('aborted', 'AbortError'); } };
  await assert.rejects(searchBoards({ base: BASE, query: 'pump', fetch: aborted.fetch }), { name: 'AbortError' });
  await assert.rejects(searchBoards({ base: '', query: 'pump', fetch: junk.fetch }), /no server/);
});

test('hits are grouped by board in the order of each board’s best hit, and counted in words', () => {
  const results = [hit('b2', '1@1'), hit('b1', '2@1'), hit('b2', '3@1')];
  assert.deepEqual(groupByBoard(results).map((group) => [group.board, group.matches.map((h) => h.item)]), [
    ['b2', ['1@1', '3@1']],
    ['b1', ['2@1']],
  ]);
  assert.equal(matchesSentence(results), '3 matches in 2 boards');
  assert.equal(matchesSentence([results[0]]), '1 match in 1 board');
  assert.equal(matchesSentence([]), 'No matches');
  assert.match(partialSearchSentence(4), /^4 boards were searched so far/);
  assert.match(partialSearchSentence(0), /^Not every board was searched/);
});

test('a board link names the board, the item and the query, and a token only when given', () => {
  const link = new URL(boardLink({ href: 'http://127.0.0.1:7878/index.html?board=old&token=t&x=1', board: 'b 2', item: '4@1', find: 'oil pump', token: 't' }));
  assert.equal(link.pathname, '/index.html');
  assert.deepEqual([...link.searchParams], [['board', 'b 2'], ['item', '4@1'], ['find', 'oil pump'], ['token', 't']]);
  const bare = new URL(boardLink({ href: 'http://127.0.0.1:7878/boards.html', board: 'b1' }));
  assert.deepEqual([...bare.searchParams], [['board', 'b1']]);
});

class Node extends EventTarget {
  constructor(tag) {
    super();
    this.tagName = tag;
    this.children = [];
    this.attributes = {};
    this.own = '';
  }

  get textContent() {
    return this.own + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this.children = [];
    this.own = String(value);
  }

  set innerHTML(_value) {
    throw new Error('innerHTML must never be written');
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
}

function fakeDoc() {
  const styles = new Map();
  return {
    head: { append: (style) => styles.set(style.id, style) },
    getElementById: (id) => styles.get(id) || null,
    createElement: (tag) => new Node(tag),
    styles,
  };
}

test('rows are drawn with textContent only, grouped, this board marked, and a press opens the hit', () => {
  const doc = fakeDoc();
  const list = new Node('div');
  const opened = [];
  const evil = '<img src=x onerror=alert(1)>';
  const results = [hit('b2', '1@1', { title: evil }), hit('b1', '2@1'), hit('b2', '3@1', { excerpt: evil })];
  const buttons = renderMatches(list, results, { doc, currentBoard: 'b1', onOpen: (h) => opened.push(h.item) });
  assert.equal(buttons.length, 3);
  assert.equal(list.children.length, 2, 'one group per board');
  const [first, second] = list.children;
  assert.equal(first.children[0].textContent, evil, 'a hostile title stays text');
  assert.equal(second.children[0].textContent, 'Board b1This board');
  buttons[1].dispatchEvent(new Event('click'));
  assert.deepEqual(opened, ['3@1'], 'buttons are in drawn order: b2’s two hits, then b1’s');
  assert.ok(doc.styles.has('velm-search-style'));
  renderMatches(list, [], { doc });
  assert.equal(list.children.length, 0, 'emptied by textContent');
});

test('framed or not', () => {
  const page = {};
  page.self = page;
  page.top = page;
  assert.equal(isFramed(page), false);
  assert.equal(isFramed({ self: {}, top: {} }), true);
  const crossOrigin = { self: {} };
  Object.defineProperty(crossOrigin, 'top', { get() { throw new Error('SecurityError'); } });
  assert.equal(isFramed(crossOrigin), true);
});

test('opening another board asks the shell first; a standalone page goes there itself', () => {
  const handled = Object.assign(new EventTarget(), { CustomEvent });
  let asked = null;
  handled.addEventListener('velm:open-board', (event) => {
    asked = event.detail;
    event.preventDefault();
  });
  assert.equal(openBoardElsewhere(handled, { id: 'b2', title: 'Two', item: '4@1', find: 'pump' }), 'host');
  assert.deepEqual(asked, { id: 'b2', title: 'Two', item: '4@1', find: 'pump' });

  const assigned = [];
  const standalone = Object.assign(new EventTarget(), {
    CustomEvent,
    location: { href: 'http://127.0.0.1:7878/index.html?board=b1&token=t', assign: (url) => assigned.push(url) },
  });
  standalone.self = standalone;
  standalone.top = standalone;
  assert.equal(openBoardElsewhere(standalone, { id: 'b 2', item: '4@1', find: 'oil pump' }, { token: 't' }), 'navigated');
  const url = new URL(assigned[0]);
  assert.equal(url.pathname, '/index.html');
  assert.equal(url.searchParams.get('board'), 'b 2');
  assert.equal(url.searchParams.get('item'), '4@1');
  assert.equal(url.searchParams.get('find'), 'oil pump');
  assert.equal(url.searchParams.get('token'), 't');

  const framed = Object.assign(new EventTarget(), { CustomEvent, location: standalone.location });
  framed.self = framed;
  framed.top = {};
  assert.equal(openBoardElsewhere(framed, { id: 'b3' }), 'unanswered');
});

