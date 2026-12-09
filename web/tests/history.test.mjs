// `web/history.js` under `node --test`: the list and its sentences, the label rules the server
// enforces, and the order a restore takes — edits sent, a point of now kept, then the revert —
// driven against a fake board module and a fake server.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_LABEL,
  beforeRestoreLabel,
  changesSentence,
  checkLabel,
  clockFrom,
  dayLabel,
  flushEdits,
  groupByDay,
  historyFailure,
  listPoints,
  parsePoints,
  pointDetail,
  pointName,
  readPoint,
  restoreOpened,
  savePoint,
  timeLabel,
  whenLabel,
} from '../history.js';

const UTC = { locale: 'en-GB', timeZone: 'UTC' };
const NOW = Date.UTC(2026, 11, 9, 16, 30); // 9 December 2026, 16:30 UTC
const fastWin = { setTimeout: (fn) => setTimeout(fn, 0) };

test('the server’s list is validated, and anything unusable is dropped', () => {
  const points = parsePoints({
    points: [
      { id: 7, created: NOW - 60_000, label: null, automatic: true, title: 'Engine bay', items: 12, bytes: 4096 },
      { id: 6, created: NOW - 3_600_000, label: '  Before the merge ', automatic: false, title: 'Engine', items: 9, bytes: 2048 },
      { id: 'x', created: NOW },
      { id: 5 },
      null,
    ],
  });
  assert.equal(points.length, 2);
  assert.deepEqual(points[0], { id: 7, created: NOW - 60_000, label: null, automatic: true, title: 'Engine bay', items: 12, bytes: 4096 });
  assert.equal(points[1].label, 'Before the merge');
  assert.equal(parsePoints({}), null);
  assert.equal(parsePoints(null), null);
});

test('a label is checked by the server’s own rules before it is sent', () => {
  assert.deepEqual(checkLabel('  Before the demo  '), { ok: true, label: 'Before the demo' });
  assert.equal(checkLabel('   ').ok, false);
  assert.equal(checkLabel('a'.repeat(MAX_LABEL)).ok, true);
  assert.equal(checkLabel('a'.repeat(MAX_LABEL + 1)).ok, false);
  assert.equal(checkLabel('🙂'.repeat(MAX_LABEL)).ok, true, 'counted in characters, not UTF-16 units');
  assert.equal(checkLabel('tab\there').ok, false);
});

test('points are grouped under Today, Yesterday and the date', () => {
  assert.equal(dayLabel(NOW - 3_600_000, NOW, UTC), 'Today');
  assert.equal(dayLabel(NOW - 20 * 3_600_000, NOW, UTC), 'Yesterday');
  // The words come from the platform's own date formatting, whose punctuation varies between
  // ICU versions, so the parts are checked rather than the commas between them.
  const thisYear = dayLabel(Date.UTC(2026, 10, 3, 9), NOW, UTC);
  assert.match(thisYear, /Tuesday/);
  assert.match(thisYear, /3 November/);
  assert.doesNotMatch(thisYear, /2026/, 'no year for a date this year');
  const lastYear = dayLabel(Date.UTC(2025, 10, 3, 9), NOW, UTC);
  assert.match(lastYear, /Monday/);
  assert.match(lastYear, /3 November/);
  assert.match(lastYear, /2025/);
  const groups = groupByDay([
    { id: 3, created: NOW - 60_000 },
    { id: 2, created: NOW - 120_000 },
    { id: 1, created: NOW - 30 * 3_600_000 },
  ], NOW, UTC);
  assert.deepEqual(groups.map((g) => [g.day, g.points.map((p) => p.id)]), [['Today', [3, 2]], ['Yesterday', [1]]]);
});

test('a point is named by its label, else by how it was made, and says when the board had another name', () => {
  assert.equal(pointName({ label: 'Before restoring', automatic: false }), 'Before restoring');
  assert.equal(pointName({ label: null, automatic: true }), 'Automatic save');
  assert.equal(pointName({ label: null, automatic: false }), 'Saved version');
  assert.equal(pointDetail({ items: 1, title: 'Engine bay' }, 'Engine bay'), '1 item');
  assert.equal(pointDetail({ items: 1200, title: 'Engine' }, 'Engine bay'), '1,200 items · called “Engine”');
});

test('what a restore would do is said in one sentence', () => {
  assert.equal(changesSentence({ brought_back: 0, removed: 0, changed: 0, same: 4, retitled: false }), 'This is the board as it is now.');
  assert.equal(changesSentence({ brought_back: 3, removed: 0, changed: 0 }), 'Restoring brings back 3 items.');
  assert.equal(
    changesSentence({ brought_back: 1, removed: 2, changed: 5 }),
    'Restoring brings back 1 item, removes 2 items added since and puts 5 items back the way they were.',
  );
  assert.equal(changesSentence({ changed: 1 }), 'Restoring puts 1 item back the way it was.');
  assert.equal(
    changesSentence({ removed: 1, retitled: true }, 'Engine'),
    'Restoring removes 1 item added since and names the board “Engine” again.',
  );
  assert.equal(changesSentence({ retitled: true }, 'Engine'), 'Restoring changes no item and names the board “Engine” again.');
});

test('the point kept before a restore is labelled with the time restored to, within the server’s limit', () => {
  const label = beforeRestoreLabel({ created: Date.UTC(2026, 11, 9, 14, 5) }, UTC);
  assert.equal(label, 'Before restoring the version from 9 Dec 2026, 14:05');
  assert.equal(checkLabel(label).ok, true);
});

test('a failure status becomes a sentence', () => {
  assert.match(historyFailure(404), /no versions for this board/);
  assert.match(historyFailure(401), /sign-in/);
  assert.match(historyFailure(500), /HTTP 500/);
});

/** A fake board module, recording the order of calls. */
function fakeBoard({ states = ['unsaved', 'unsaved', 'clean'], restore = { ok: true, changed: true, items: 4, title: 'Engine' } } = {}) {
  const log = [];
  let at = 0;
  return {
    log,
    push_now() {
      log.push('push_now');
    },
    push_state() {
      const state = states[Math.min(at, states.length - 1)];
      at += 1;
      log.push(`state:${state}`);
      return state;
    },
    velm_point_restore() {
      log.push('restore');
      return JSON.stringify(restore);
    },
  };
}

test('flushEdits waits for the server to have every edit, and gives up at the limit', async () => {
  const board = fakeBoard();
  assert.equal(await flushEdits(board, { win: fastWin }), true);
  assert.deepEqual(board.log, ['push_now', 'state:unsaved', 'push_now', 'state:unsaved', 'push_now', 'state:clean']);
  let clock = 0;
  const stuck = fakeBoard({ states: ['unsaved'] });
  assert.equal(await flushEdits(stuck, { win: fastWin, limit: 250, now: () => (clock += 100) }), false);
  assert.equal(await flushEdits({}, { win: fastWin }), true, 'a build without push has nothing to send');
});

test('a restore sends the edits, keeps a point of now, then reverts — in that order', async () => {
  const board = fakeBoard({ states: ['clean'] });
  const kept = [];
  const answer = await restoreOpened(board, { created: Date.UTC(2026, 11, 9, 14, 5) }, {
    win: fastWin,
    labelOptions: UTC,
    keepNow: async (label) => {
      kept.push(label);
      board.log.push('keep');
    },
  });
  assert.deepEqual(answer, { ok: true, changed: true, items: 4, title: 'Engine' });
  assert.deepEqual(kept, ['Before restoring the version from 9 Dec 2026, 14:05']);
  assert.deepEqual(board.log, ['push_now', 'state:clean', 'keep', 'restore', 'push_now']);
});

test('a restore with edits still unsent restores nothing and keeps nothing', async () => {
  const board = fakeBoard();
  let kept = 0;
  await assert.rejects(
    restoreOpened(board, { created: NOW }, { win: fastWin, flush: async () => false, keepNow: async () => { kept += 1; } }),
    /have not reached the server yet/,
  );
  assert.equal(kept, 0);
  assert.ok(!board.log.includes('restore'));
});

test('a failed point of now stops the restore before the board is touched', async () => {
  const board = fakeBoard({ states: ['clean'] });
  await assert.rejects(
    restoreOpened(board, { created: NOW }, { win: fastWin, keepNow: async () => { throw new Error('The server could not be reached.'); } }),
    /could not be reached/,
  );
  assert.ok(!board.log.includes('restore'));
});

test('a refused restore says why, and a busy board is waited out', async () => {
  let calls = 0;
  const board = {
    velm_point_restore: () => (++calls < 3 ? '{"ok":false,"error":"busy"}'
      : '{"ok":false,"error":"That restore point belongs to a different board."}'),
  };
  await assert.rejects(
    restoreOpened(board, { created: NOW }, { win: fastWin, flush: async () => true, keepNow: async () => {} }),
    /different board/,
  );
  assert.equal(calls, 3);
});

/** A fake velmd for the history routes. */
function fakeServer() {
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    const path = new URL(url).pathname;
    if (path === '/api/v1/boards/engine%20bay/history' && (init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify({ points: [{ id: 2, created: NOW, label: null, automatic: true, title: 'E', items: 1, bytes: 10 }] }));
    }
    if (path === '/api/v1/boards/engine%20bay/history/2') return new Response(new Uint8Array([1, 2, 3]));
    if (path === '/api/v1/boards/engine%20bay/history' && init.method === 'POST') {
      const { label } = JSON.parse(init.body);
      if (label.length > 120) return new Response('that label is longer than 120 characters\n', { status: 400 });
      return new Response(JSON.stringify({ id: 3, label }));
    }
    return new Response('no such board\n', { status: 404 });
  };
  return { requests, win: { fetch } };
}

test('the routes are the ones velmd serves, the id is encoded, and the token is a header', async () => {
  const server = fakeServer();
  const api = 'http://127.0.0.1:7878/';
  const points = await listPoints(server.win, api, 'engine bay', 's3cret');
  assert.equal(points.length, 1);
  assert.deepEqual([...(await readPoint(server.win, api, 'engine bay', null, 2))], [1, 2, 3]);
  const made = await savePoint(server.win, api, 'engine bay', null, ' Before the demo ');
  assert.deepEqual(made, { id: 3, label: 'Before the demo' });
  assert.equal(server.requests[0].headers.Authorization, 'Bearer s3cret');
  assert.equal(server.requests[1].headers.Authorization, undefined, 'no token, no header');
  assert.ok(server.requests.every((request) => !request.url.includes('token')), 'never a token in a URL');
  assert.equal(server.requests[2].headers['Content-Type'], 'application/json');
  await assert.rejects(listPoints(server.win, api, 'missing', null), /no versions for this board/);
});

test('times follow the reader’s clock: the host’s 12/24-hour switch when it says, the language otherwise', () => {
  const at = Date.UTC(2026, 11, 9, 16, 31);
  // `\s`, because newer ICU puts a narrow no-break space before AM/PM.
  assert.match(timeLabel(at, { locale: 'en-US', timeZone: 'UTC' }), /^4:31\sPM$/, 'never "04:31 PM"');
  assert.equal(timeLabel(at, { locale: 'en-GB', timeZone: 'UTC' }), '16:31');
  assert.equal(timeLabel(at, { locale: 'en-US', timeZone: 'UTC', hourCycle: 'h23' }), '16:31');
  assert.match(timeLabel(at, { locale: 'en-GB', timeZone: 'UTC', hourCycle: 'h12' }), /^4:31\s?pm$/i);
  assert.match(timeLabel(Date.UTC(2026, 11, 9, 9, 5), { locale: 'en-GB', timeZone: 'UTC' }), /^09:05$|^9:05$/);
  assert.match(whenLabel(at, { locale: 'en-US', timeZone: 'UTC', hourCycle: 'h23' }), /16:31/);
  assert.match(whenLabel(at, { locale: 'en-GB', timeZone: 'UTC', hourCycle: 'h12' }), /4:31\s?pm/i);
  assert.equal(timeLabel(at, { locale: 'en-GB', timeZone: 'UTC', hourCycle: 'nonsense' }), '16:31', 'an unknown cycle is ignored');

  const root = (velmClock) => ({ documentElement: { dataset: velmClock ? { velmClock } : {} } });
  assert.deepEqual(clockFrom(root('24')), { hourCycle: 'h23' });
  assert.deepEqual(clockFrom(root('12')), { hourCycle: 'h12' });
  assert.deepEqual(clockFrom(root(null)), {});
  assert.deepEqual(clockFrom(root('25')), {});
  assert.deepEqual(clockFrom(null), {});
});
