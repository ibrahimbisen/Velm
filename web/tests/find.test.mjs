// `web/find.js` under `node --test`, on a small fake page: a settled query shows its first match
// and selects it as the desktop's find bar does, a match that has gone does not send the bar
// round in a loop, and a board opened from a search across boards (`?find=&item=`) opens the bar
// on that query with the item's row marked and the camera left where `viewer.js` put it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { allBoardsTarget, arrivalFrom, arrivalOf, countLabel, mountFind, unmountFind } from '../find.js';

class FakeElement extends EventTarget {
  constructor(doc, tag) {
    super();
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.style = {};
    this.dataset = {};
    this.hidden = false;
    this.className = '';
    this.value = '';
    this.parent = null;
    this.text = '';
  }

  get textContent() {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.text = String(value);
  }

  set innerHTML(value) {
    this.markup = String(value);
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  insertAdjacentElement(_where, node) {
    this.ownerDocument.body.append(node);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  select() {}

  scrollIntoView() {}

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
}

function fakePage(href = 'http://127.0.0.1:7878/index.html?board=b1') {
  const win = Object.assign(new EventTarget(), {
    CustomEvent,
    innerWidth: 1200,
    innerHeight: 800,
    location: { href, assign: (url) => win.assigned.push(url) },
    assigned: [],
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: () => 0,
  });
  win.self = win;
  win.top = win;
  const doc = {
    defaultView: win,
    activeElement: null,
    getElementById: () => null,
    querySelector: () => null,
    createElement: (tag) => new FakeElement(doc, tag),
  };
  doc.head = new FakeElement(doc, 'head');
  doc.body = new FakeElement(doc, 'body');
  const canvas = new FakeElement(doc, 'canvas');
  return { win, doc, canvas };
}

/** A board module whose `find()` answers three matches, recording the calls that move things. */
function fakeBoard({ lands = () => true, sceneOf = () => -1, select = true } = {}) {
  const calls = [];
  const mod = {
    find: (query) => {
      calls.push(['find', query]);
      return JSON.stringify({
        matches: [
          { item: 5, where: 'Sticky note', excerpt: 'pump one' },
          { item: 6, where: 'Text in Engine bay', excerpt: 'pump two' },
          { item: 9, where: 'Shape', excerpt: 'pump three' },
        ],
        indexed: 40,
        partial: false,
      });
    },
    focus_match: (item) => {
      calls.push(['focus', item]);
      return lands(item);
    },
    velm_scene_of: (item) => {
      calls.push(['scene_of', item]);
      return sceneOf(item);
    },
  };
  if (select) {
    mod.velm_select_match = (item) => {
      calls.push(['select', item]);
      return true;
    };
  }
  return { mod, calls };
}

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('an arrival is read from the address, and only a document id is kept as the item', () => {
  assert.deepEqual(arrivalFrom({ href: 'http://h/index.html?board=b&find=%20oil%20pump%20&item=42@7' }), { find: 'oil pump', item: '42@7' });
  assert.deepEqual(arrivalFrom({ href: 'http://h/index.html?find=pump&item=<script>' }), { find: 'pump', item: null });
  assert.deepEqual(arrivalFrom({ href: 'http://h/index.html?board=b&item=42@7' }), { find: null, item: '42@7' });
  assert.equal(arrivalFrom({ href: 'http://h/index.html?board=b&item=nope' }), null, 'nothing usable, no arrival');
  assert.equal(arrivalFrom({ href: 'http://h/index.html?find=%20%20' }), null);
  assert.equal(arrivalFrom(null), null);
  const long = arrivalFrom({ href: `http://h/?find=${encodeURIComponent('🙂'.repeat(300))}` });
  assert.equal(Array.from(long.find).length, 256, 'cut by code point, to the server’s bound');
});

test('a settled query shows its first match and selects it; Enter steps on from there', () => {
  const page = fakePage();
  const board = fakeBoard();
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  find.search('pump');
  assert.deepEqual(board.calls, [['find', 'pump'], ['focus', 5], ['select', 5]]);
  assert.equal(find.current(), 0);
  assert.equal(countLabel(3, find.current()), '1 of 3');
  find.step(1);
  assert.deepEqual(board.calls.slice(3), [['focus', 6], ['select', 6]]);
  assert.equal(find.current(), 1);
  find.step(-1);
  find.step(-1);
  assert.equal(find.current(), 2, 'backwards from the first wraps to the last');
  find.unmount();
});

test('a board that cannot select still shows the match', () => {
  const page = fakePage();
  const board = fakeBoard({ select: false });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  find.search('pump');
  assert.deepEqual(board.calls, [['find', 'pump'], ['focus', 5]]);
  assert.equal(find.current(), 0);
  find.unmount();
});

test('a match that will not land does not send the bar round in a loop', () => {
  const page = fakePage();
  const board = fakeBoard({ lands: () => false });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  find.search('pump');
  assert.deepEqual(board.calls, [['find', 'pump'], ['focus', 5]], 'one try, no re-run, nothing selected');
  find.step(1);
  // A pressed step that misses searches again — once, without jumping.
  assert.deepEqual(board.calls.slice(2), [['focus', 6], ['find', 'pump']]);
  assert.equal(find.current(), -1);
  find.unmount();
});

test('a board opened on an item opens the bar on the query with that row marked, camera untouched', async () => {
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&item=4@1&find=pump');
  const board = fakeBoard({ sceneOf: (item) => (item === '4@1' ? 6 : -1) });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  assert.equal(find.isOpen(), true);
  assert.equal(find.input.value, 'pump');
  assert.equal(page.doc.activeElement, null, 'the field does not take the keyboard from the board');
  assert.deepEqual(board.calls, [['find', 'pump'], ['scene_of', '4@1'], ['select', 6]], 'selected, never moved');
  assert.equal(find.current(), 1);
  find.step(1);
  assert.deepEqual(board.calls.slice(3), [['focus', 9], ['select', 9]], 'Enter carries on from the item');
  find.unmount();
});

test('a message is read with the address rules: a document id or no item, the words cut, nothing else taken', () => {
  assert.deepEqual(arrivalOf({ find: '  oil pump ', item: '42@7' }), { find: 'oil pump', item: '42@7' });
  assert.deepEqual(arrivalOf({ find: 'pump', item: '<script>' }), { find: 'pump', item: null });
  assert.deepEqual(arrivalOf({ item: ' 42@7 ' }), { find: null, item: '42@7' });
  assert.equal(arrivalOf({ find: '   ', item: 'nope' }), null, 'nothing usable, no arrival');
  assert.equal(arrivalOf({ find: 7, item: 42 }), null, 'only strings count');
  assert.equal(arrivalOf(null), null);
  assert.equal(arrivalOf('pump'), null);
  const long = arrivalOf({ find: '🙂'.repeat(300) });
  assert.equal(Array.from(long.find).length, 256, 'cut by code point, as the address is');
});

test('a hit on a board already open puts its words in the bar and marks its row, camera untouched', () => {
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1');
  const board = fakeBoard({ sceneOf: (item) => (item === '4@1' ? 9 : -1) });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  assert.equal(find.isOpen(), false);
  assert.deepEqual(board.calls, [], 'an address with no arrival does nothing');
  assert.equal(find.arrive({ find: ' pump ', item: '4@1' }), true);
  assert.equal(find.isOpen(), true);
  assert.equal(find.input.value, 'pump');
  assert.equal(page.doc.activeElement, null, 'the field does not take the keyboard from the board');
  assert.deepEqual(board.calls, [['find', 'pump'], ['scene_of', '4@1'], ['select', 9]], 'selected, never moved');
  assert.equal(find.current(), 2);
  assert.equal(find.arrive({ find: '', item: 'bad' }), false, 'nothing usable is refused');
  assert.equal(find.input.value, 'pump', 'and leaves the bar as it was');
  find.unmount();
  assert.equal(find.arrive({ find: 'pump' }), false, 'an unmounted bar takes nothing');
});

test('a later hit replaces the words of the first one', () => {
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&item=4@1&find=pump');
  const board = fakeBoard({ sceneOf: (item) => (item === '4@1' ? 6 : -1) });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  board.calls.length = 0;
  find.arrive({ find: 'valve' });
  assert.equal(find.input.value, 'valve');
  assert.deepEqual(board.calls, [['find', 'valve'], ['focus', 5], ['select', 5]], 'no item: the first match, as a typed query');
  find.unmount();
});

test('an item gone since the search shows the first match instead, and says so', () => {
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&item=4@1&find=pump');
  const board = fakeBoard({ sceneOf: () => -1 });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  assert.deepEqual(board.calls, [['find', 'pump'], ['scene_of', '4@1'], ['focus', 5], ['select', 5]]);
  assert.equal(find.current(), 0);
  const note = find.panel.children.find((child) => child.className === 'velm-find-note');
  assert.match(note.textContent, /no longer on this board/);
  find.unmount();
});

test('a busy board is asked again before the row is marked', async () => {
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&item=4@1&find=pump');
  let asked = 0;
  const board = fakeBoard({ sceneOf: () => (++asked < 3 ? -2 : 9) });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  assert.equal(find.current(), -1);
  await settle(100);
  assert.equal(asked, 3);
  assert.equal(find.current(), 2);
  assert.deepEqual(board.calls.at(-1), ['select', 9]);
  assert.ok(!board.calls.some(([verb]) => verb === 'focus'), 'the camera stayed on the item');
  unmountFind();
});

test('a link with a query and no item shows the first match, as a typed query does', () => {
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&find=pump');
  const board = fakeBoard();
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  assert.deepEqual(board.calls, [['find', 'pump'], ['focus', 5], ['select', 5]]);
  find.unmount();
});

test('All boards is offered only where a server can search every board', () => {
  const hosted = allBoardsTarget({ apiBase: 'http://127.0.0.1:9000', location: { href: 'http://app.local/velm/index.html?embed=1&tab=1&board=b1' } });
  assert.deepEqual(hosted, { base: 'http://127.0.0.1:9000/', board: 'b1', token: null }, 'in a host: no token, embed.js adds it');
  const standalone = allBoardsTarget({ apiBase: '', location: { href: 'http://127.0.0.1:7878/index.html?board=b1&token=t' } });
  assert.deepEqual(standalone, { base: 'http://127.0.0.1:7878/', board: 'b1', token: 't' });
  assert.equal(allBoardsTarget({ apiBase: '', location: { href: 'http://127.0.0.1:5500/web/index.html' } }), null, 'the static board');
  assert.equal(allBoardsTarget({ location: { href: 'http://h/index.html?board=b1' } }), null, 'an older viewer passes no apiBase');
  assert.equal(allBoardsTarget({ apiBase: 'javascript:alert(1)', location: { href: 'http://h/?board=b1' } }), null);

  const page = fakePage('http://127.0.0.1:5500/web/index.html');
  const without = mountFind(fakeBoard().mod, { canvas: page.canvas, document: page.doc, apiBase: '' });
  assert.equal(without.panel.children.find((child) => child.className === 'velm-find-scope').hidden, true);
  without.setScope('all');
  assert.equal(without.scope(), 'board', 'no switching to a place that cannot be searched');
  without.unmount();
});

function keydown(target, key, extra = {}) {
  const event = new Event('keydown', { cancelable: true });
  Object.assign(event, { key, shiftKey: false, ...extra });
  target.dispatchEvent(event);
  return event;
}

test('All boards asks the server, draws its answer by board, and Enter marks then opens', async (t) => {
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({
      results: [
        { board: 'b2', title: 'Engines', item: '4@1', kind: 'sticky', where: 'Sticky note', excerpt: 'oil pump' },
        { board: 'b1', title: 'This one', item: '7@1', kind: 'text', where: 'Text', excerpt: 'pump' },
      ],
      searched: 2,
      partial: false,
    }));
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&token=t');
  const board = fakeBoard();
  const revealed = [];
  board.mod.velm_reveal_item = (item) => {
    revealed.push(item);
    return 'ok';
  };
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc, apiBase: '' });
  const scope = find.panel.children.find((child) => child.className === 'velm-find-scope');
  assert.equal(scope.hidden, false);
  find.open();
  find.input.value = 'pump';
  find.setScope('all');
  await settle(10);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:7878/api/v1/search?q=pump&limit=50');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer t', 'the standalone page’s own sign-in, as a header');
  const answer = find.everywhere();
  assert.equal(answer.results.length, 2);
  assert.deepEqual(answer.ordered.map((hit) => hit.item), ['4@1', '7@1']);
  assert.equal(find.list.children.length, 2, 'a group per board');
  assert.ok(!board.calls.some(([verb]) => verb === 'focus'), 'searching every board moves nothing here');

  const asked = [];
  page.win.addEventListener('velm:open-board', (event) => {
    asked.push(event.detail);
    event.preventDefault();
  });
  keydown(find.input, 'Enter');
  assert.equal(find.everywhere().current, 0, 'the first Enter marks the best row');
  assert.deepEqual(asked, []);
  keydown(find.input, 'Enter');
  assert.deepEqual(asked, [{ id: 'b2', title: 'Engines', item: '4@1', find: 'pump' }], 'the next one opens it, through the shell');
  keydown(find.input, 'ArrowDown');
  keydown(find.input, 'Enter');
  await settle(5);
  assert.deepEqual(revealed, ['7@1'], 'a hit on this board is shown here');
  assert.deepEqual(page.win.assigned, [], 'nothing navigated');

  find.setScope('board');
  assert.equal(find.scope(), 'board');
  assert.ok(!board.calls.some(([verb]) => verb === 'focus'), 'coming back does not move the camera');
  find.unmount();
});

test('a standalone page that nobody answers goes to the other board itself', async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    results: [{ board: 'b2', title: 'Engines', item: '4@1', where: 'Sticky note', excerpt: 'pump' }], searched: 1, partial: false,
  }));
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&token=t');
  const find = mountFind(fakeBoard().mod, { canvas: page.canvas, document: page.doc, apiBase: '' });
  find.input.value = 'pump';
  find.setScope('all');
  await settle(10);
  keydown(find.input, 'Enter');
  keydown(find.input, 'Enter');
  const went = new URL(page.win.assigned[0]);
  assert.deepEqual([...went.searchParams], [['board', 'b2'], ['item', '4@1'], ['find', 'pump'], ['token', 't']]);
  find.unmount();
});

test('a failed search across boards says why, and an empty one says so', async (t) => {
  const realFetch = globalThis.fetch;
  let status = 404;
  globalThis.fetch = async () => (status === 200
    ? new Response(JSON.stringify({ results: [], searched: 4, partial: false }))
    : new Response('no', { status }));
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1');
  const find = mountFind(fakeBoard().mod, { canvas: page.canvas, document: page.doc, apiBase: '' });
  find.input.value = 'pump';
  find.setScope('all');
  await settle(10);
  const note = find.panel.children.find((child) => child.className === 'velm-find-note');
  assert.match(note.textContent, /cannot search inside boards yet/);
  status = 200;
  find.input.dispatchEvent(new Event('input'));
  await settle(350);
  assert.equal(note.textContent, '');
  assert.equal(find.list.textContent, 'Nothing in any board matches that.');
  find.unmount();
});

test('a board opened on an item with no query selects it and leaves the bar shut', () => {
  const page = fakePage('http://127.0.0.1:7878/index.html?board=b1&item=4@1');
  const board = fakeBoard({ sceneOf: () => 6 });
  const find = mountFind(board.mod, { canvas: page.canvas, document: page.doc });
  assert.equal(find.isOpen(), false);
  assert.deepEqual(board.calls, [['scene_of', '4@1'], ['select', 6]]);
  find.unmount();
});
