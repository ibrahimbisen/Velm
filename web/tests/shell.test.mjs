// The pure parts of `web/shell.js` (board tabs), `web/library-ui.js` (menu placement),
// `web/pictures.js` (upload routes, dropped links) and `web/boards.js` (failures in a host).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_TABS,
  boardOpenTarget,
  chooseEvictions,
  describeState,
  neighbourAfterClose,
  readSavedTabs,
  revealFor,
  tabUrl,
  writeSavedTabs,
} from '../shell.js';
import { placeMenu } from '../library-ui.js';
import { CLIP_TYPE, clipMarker, droppedLink, isTypingTarget, isUploadRoute } from '../pictures.js';
import { describeHostedFailure } from '../boards.js';

const PAGE = 'http://app.local/velm/boards.html?embed=1&api=x&debug=1';

test('a hit on a board already open tells its tab the item and the words', () => {
  assert.deepEqual(revealFor({ item: '42@7', find: 'red car' }), { item: '42@7', find: 'red car' });
  assert.deepEqual(revealFor({ item: '42@7', find: null }), { item: '42@7' }, 'no words: the item alone, as before');
  assert.deepEqual(revealFor({ item: null, find: 'red car' }), { find: 'red car' });
  assert.equal(revealFor({ item: '', find: '' }), null, 'nothing to show');
  assert.equal(revealFor({ item: 42, find: ['x'] }), null, 'only strings');
  assert.equal(revealFor(undefined), null);
  // The request a board tab or the host makes reaches the open tab with both.
  const target = boardOpenTarget({ id: 'b1', item: '42@7', find: 'red car' });
  assert.deepEqual(revealFor(target.extra), { item: '42@7', find: 'red car' });
});

test('a tab is the board page, framed, with nothing secret in its address', () => {
  const url = new URL(tabUrl(PAGE, 'my board', { item: '42@7', find: 'red car' }));
  assert.equal(url.pathname, '/velm/index.html');
  assert.equal(url.searchParams.get('embed'), '1');
  assert.equal(url.searchParams.get('tab'), '1');
  assert.equal(url.searchParams.get('board'), 'my board');
  assert.equal(url.searchParams.get('item'), '42@7');
  assert.equal(url.searchParams.get('find'), 'red car');
  assert.equal(url.searchParams.get('debug'), '1', 'diagnostics follow the page');
  assert.equal(url.searchParams.has('api'), false, 'the API base comes by message, like the token');
  assert.equal(url.searchParams.has('token'), false);
});

test('saved tabs survive a reload and nothing malformed survives with them', () => {
  const tabs = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', frame: {} }];
  const raw = writeSavedTabs(tabs, 'b');
  assert.deepEqual(JSON.parse(raw), { v: 1, tabs: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], active: 'b' });
  assert.deepEqual(readSavedTabs(raw), { tabs: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], active: 'b' });

  assert.deepEqual(readSavedTabs('not json'), { tabs: [], active: null });
  assert.deepEqual(readSavedTabs(JSON.stringify({ v: 2, tabs: [] })), { tabs: [], active: null });
  const messy = readSavedTabs(JSON.stringify({
    v: 1,
    tabs: [{ id: 'a' }, { id: 'a', title: 'dup' }, { id: '' }, { id: 5 }, null, { id: 'c', title: 'C' }],
    active: 'gone',
  }));
  assert.deepEqual(messy, { tabs: [{ id: 'a', title: 'a' }, { id: 'c', title: 'C' }], active: null });
  const many = Array.from({ length: MAX_TABS + 5 }, (_, i) => ({ id: `b${i}`, title: '' }));
  assert.equal(readSavedTabs(JSON.stringify({ v: 1, tabs: many })).tabs.length, MAX_TABS);
});

test('evictions: least recently used first, never the front, never unsaved or loading', () => {
  const tabs = [
    { id: 'a', live: true, lastUsed: 1, unsaved: false, state: 'ready' },
    { id: 'b', live: true, lastUsed: 2, unsaved: true, state: 'ready' },
    { id: 'c', live: true, lastUsed: 3, unsaved: false, state: 'loading' },
    { id: 'd', live: true, lastUsed: 4, unsaved: false, state: 'ready' },
    { id: 'e', live: true, lastUsed: 5, unsaved: false, state: 'ready' },
    { id: 'f', live: false, lastUsed: 0, unsaved: false, state: 'sleeping' },
  ];
  assert.deepEqual(chooseEvictions(tabs, { maxLive: 4, activeId: 'e' }), ['a']);
  assert.deepEqual(chooseEvictions(tabs, { maxLive: 2, activeId: 'e' }), ['a', 'd']);
  assert.deepEqual(chooseEvictions(tabs, { maxLive: 1, activeId: 'a' }), ['d', 'e'], 'b and c are never taken');
  assert.deepEqual(chooseEvictions(tabs, { maxLive: 5, activeId: 'e' }), []);
});

test('velm:state describes the front tab and every tab', () => {
  const tabs = [{ id: 'a', title: 'A', unsaved: false }, { id: 'b', title: 'B', unsaved: true }];
  assert.deepEqual(describeState(tabs, 'a'), {
    page: 'board',
    board: { id: 'a', title: 'A' },
    tabs: [{ id: 'a', title: 'A', unsaved: false }, { id: 'b', title: 'B', unsaved: true }],
    unsaved: true,
  });
  assert.deepEqual(describeState([], null), { page: 'library', board: null, tabs: [], unsaved: false });
});

test('closing a tab brings its right-hand neighbour to the front, else its left', () => {
  assert.equal(neighbourAfterClose(['a', 'b', 'c'], 1), 'c');
  assert.equal(neighbourAfterClose(['a', 'b', 'c'], 2), 'b');
  assert.equal(neighbourAfterClose(['a'], 0), null);
});

test('a menu stays on screen: under its button, flipped above near the bottom, clamped', () => {
  const viewport = { width: 800, height: 600 };
  const size = { width: 200, height: 150 };
  assert.deepEqual(placeMenu({ anchor: { left: 500, right: 520, top: 100, bottom: 120 }, size, viewport }), { left: 320, top: 124 });
  assert.deepEqual(placeMenu({ anchor: { left: 500, right: 520, top: 500, bottom: 520 }, size, viewport }), { left: 320, top: 346 });
  assert.deepEqual(placeMenu({ anchor: { left: 4, right: 24, top: 10, bottom: 30 }, size, viewport }), { left: 8, top: 34 });
  assert.deepEqual(placeMenu({ point: { x: 790, y: 590 }, size, viewport }), { left: 592, top: 442 });
});

test('pictures upload only to an API route, relative or absolute', () => {
  assert.equal(isUploadRoute('/api/v1/blobs/'), true);
  assert.equal(isUploadRoute('http://127.0.0.1:5000/api/v1/blobs/'), true);
  assert.equal(isUploadRoute('./blobs/'), false, 'a static board has nowhere to put bytes');
  assert.equal(isUploadRoute('javascript:/api/v1/blobs/'), false);
  assert.equal(isUploadRoute(null), false);
});

test('a dropped link is one http(s) address from a uri-list, comments skipped', () => {
  const transfer = (list) => ({ getData: (type) => (type === 'text/uri-list' ? list : '') });
  assert.equal(droppedLink(transfer('# from a browser\r\nhttps://example.com/a\r\nhttps://other.test/')), 'https://example.com/a');
  assert.equal(droppedLink(transfer('javascript:alert(1)')), null);
  assert.equal(droppedLink(transfer('file:///etc/passwd')), null);
  assert.equal(droppedLink(transfer('')), null);
  assert.equal(droppedLink(null), null);
});

test('inside a host a failure is a protocol code and no advice about addresses', () => {
  assert.equal(describeHostedFailure({ status: 401 }).code, 'unauthorized');
  assert.equal(describeHostedFailure({ status: 403 }).code, 'unauthorized');
  assert.equal(describeHostedFailure({ status: 500 }).code, 'internal');
  assert.equal(describeHostedFailure({ reason: 'network' }).code, 'api-unreachable');
  assert.equal(describeHostedFailure({ reason: 'timeout' }).code, 'api-unreachable');
  assert.equal(describeHostedFailure({ status: 404, reason: 'not-velmd' }).code, 'api-unreachable');
  for (const answer of [describeHostedFailure({ status: 401 }), describeHostedFailure({ reason: 'network' })]) {
    assert.equal(answer.want, 'retry');
    assert.doesNotMatch(`${answer.title} ${answer.detail}`, /passphrase|--app-origin|address/i);
  }
});

test('a copy from a board is marked as this page load\'s own, and fields keep their clipboard', () => {
  assert.equal(CLIP_TYPE, 'application/x-velm');
  const a = clipMarker();
  const b = clipMarker();
  assert.match(a, /^velm:/);
  assert.notEqual(a, b, 'two page loads never share a marker');
  assert.match(clipMarker({}), /^velm:/, 'an engine with no randomUUID still gets one');
  assert.equal(isTypingTarget({ tagName: 'INPUT' }), true);
  assert.equal(isTypingTarget({ tagName: 'textarea' }), true);
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: 'CANVAS' }), false);
  assert.equal(isTypingTarget(null), false);
});

test('a board somebody asks for opens under the library\'s name, with its item and words', () => {
  const rows = [{ id: 'b-1', title: 'Roadmap' }, { id: 'b-2', title: 'Ideas' }];
  // A tab's hit on another board: the library's title wins over the asker's.
  assert.deepEqual(boardOpenTarget({ id: 'b-1', title: 'Old name', item: '42@7', find: 'red car' }, rows), {
    board: { id: 'b-1', title: 'Roadmap' },
    extra: { item: '42@7', find: 'red car' },
    listed: true,
  });
  // A board the library has not listed (an import just made it): the request's title, and
  // the caller asks the library again.
  assert.deepEqual(boardOpenTarget({ id: 'b-9', title: 'Imported' }, rows), {
    board: { id: 'b-9', title: 'Imported' },
    extra: { item: null, find: null },
    listed: false,
  });
  // The host's `velm:open-board {id}`: no title anywhere, so the id until the library says.
  assert.deepEqual(boardOpenTarget({ id: 'b-9' }, []).board, { id: 'b-9', title: 'b-9' });
  assert.deepEqual(boardOpenTarget({ id: 'b-9' }, null).board, { id: 'b-9', title: 'b-9' }, 'no library yet');
  // Nothing malformed gets through to the tab's address.
  assert.deepEqual(boardOpenTarget({ id: 'b-1', item: '../x', find: '' }, rows).extra, { item: null, find: null });
  for (const bad of [null, {}, { id: '' }, { id: 7 }, { id: 'x'.repeat(257) }]) {
    assert.equal(boardOpenTarget(bad, rows), null);
  }
  // …and what is left goes into the address the tab is opened at.
  const target = boardOpenTarget({ id: 'b-2', item: '3@1', find: 'plan' }, rows);
  const url = new URL(tabUrl(PAGE, target.board.id, target.extra));
  assert.equal(url.searchParams.get('item'), '3@1');
  assert.equal(url.searchParams.get('find'), 'plan');
  const bare = new URL(tabUrl(PAGE, 'b-2', boardOpenTarget({ id: 'b-2' }, rows).extra));
  assert.equal(bare.searchParams.has('item') || bare.searchParams.has('find'), false, 'null is no field');
});
