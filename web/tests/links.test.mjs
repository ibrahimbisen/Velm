// `web/links.js`: the request side of link cards filling themselves in. The fold itself is
// Rust (`crates/vellum-web/src/caret/links.rs`, tested by `tests/structured.rs`). This file
// checks the loop around it with a stand-in module, a stand-in `fetch` and timers that run only
// when told to.
//
//   node --test web/tests/links.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_OUT,
  PER_TICK,
  answerFor,
  mountLinkPreviews,
  previewUrl,
  readWants,
  seenKey,
} from '../links.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A window whose timers wait to be run, and whose `fetch` answers from `routes`. */
function fakeWindow(answer) {
  const calls = [];
  const win = {
    document: { hidden: false },
    timers: [],
    setTimeout(fn) {
      this.timers.push(fn);
      return this.timers.length;
    },
    clearTimeout() {},
    fetch: async (url, init) => {
      calls.push({ url, init });
      return answer(url);
    },
  };
  return { win, calls };
}

function ok(body) {
  return { ok: true, status: 200, json: async () => body };
}

function fakeModule(wants) {
  const fills = [];
  const mod = {
    wants,
    replies: [],
    velm_link_wants() {
      return JSON.stringify(this.wants);
    },
    velm_link_fill(json) {
      fills.push(JSON.parse(json));
      return this.replies.length ? this.replies.shift() : '';
    },
  };
  return { mod, fills };
}

test('the route address carries the page address encoded, and the picture flag only when asked', () => {
  assert.equal(
    previewUrl('http://127.0.0.1:5000/', 'https://a.example/x?y=1&z=2', false),
    'http://127.0.0.1:5000/api/v1/link-preview?url=https%3A%2F%2Fa.example%2Fx%3Fy%3D1%26z%3D2',
  );
  assert.equal(previewUrl('', 'https://a.example', true), '/api/v1/link-preview?url=https%3A%2F%2Fa.example&image=1');
});

test('the dedup key is native’s: card, picture flag and address', () => {
  const words = seenKey({ doc: '1@2', url: 'https://a.example', image: false });
  const picture = seenKey({ doc: '1@2', url: 'https://a.example', image: true });
  assert.notEqual(words, picture, 'a card switched to Large must be asked again');
  assert.notEqual(words, seenKey({ doc: '3@2', url: 'https://a.example', image: false }));
});

test('wants are read defensively, and only web pages are kept', () => {
  assert.deepEqual(readWants('not json'), []);
  assert.deepEqual(readWants('{"doc":"1@1"}'), []);
  assert.deepEqual(
    readWants(JSON.stringify([
      { doc: '1@1', url: 'https://a.example', image: true },
      { doc: '2@1', url: 'mailto:x@a.example' },
      { doc: '', url: 'https://b.example' },
      { doc: '3@1', url: 'http://c.example', image: 'yes' },
    ])),
    [
      { doc: '1@1', url: 'https://a.example', image: true },
      { doc: '3@1', url: 'http://c.example', image: false },
    ],
  );
});

test('an answer keeps the card’s own address and reads blank words as none', () => {
  const answer = answerFor(
    { doc: '1@1', url: 'https://a.example' },
    { url: 'https://a.example/', title: 'A', description: '  ', provider: 7, thumbnail: null },
  );
  assert.deepEqual(answer, {
    doc: '1@1',
    url: 'https://a.example',
    title: 'A',
    description: null,
    provider: null,
    thumbnail: null,
    favicon: null,
  });
});

test('a module without the two verbs mounts nothing', () => {
  assert.equal(mountLinkPreviews({}, { win: fakeWindow(() => ok({})).win }), null);
});

test('a tick asks for three new cards, fills what comes back, and never asks twice', async () => {
  const wants = Array.from({ length: 5 }, (_, i) => ({ doc: `${i}@1`, url: `https://p${i}.example`, image: true }));
  const { mod, fills } = fakeModule(wants);
  const { win, calls } = fakeWindow((url) => ok({ title: `Page for ${url}` }));
  const loop = mountLinkPreviews(mod, { apiBase: 'http://127.0.0.1:9/', win });

  loop.tick();
  await settle();
  await settle();
  assert.equal(calls.length, PER_TICK);
  assert.ok(calls.every((call) => call.url.startsWith('http://127.0.0.1:9/api/v1/link-preview?url=https%3A%2F%2Fp')));
  assert.ok(calls.every((call) => call.url.endsWith('&image=1')));
  assert.equal(fills.flat().length, PER_TICK, 'every answer reached the board');
  assert.equal(fills[0][0].doc, '0@1');
  assert.match(fills[0][0].title, /^Page for /);

  loop.tick();
  await settle();
  await settle();
  assert.equal(calls.length, 5, 'the next tick asked only for the two not yet asked');
  loop.tick();
  await settle();
  assert.equal(calls.length, 5, 'nothing is asked twice');
  loop.stop();
});

test('a busy board keeps the answers and is offered them again', async () => {
  const { mod, fills } = fakeModule([{ doc: '1@1', url: 'https://a.example', image: false }]);
  mod.replies = ['busy', ''];
  const { win } = fakeWindow(() => ok({ title: 'A' }));
  const loop = mountLinkPreviews(mod, { win });
  loop.tick();
  await settle();
  await settle();
  assert.equal(fills.length, 1);
  assert.equal(loop.state.ready.length, 1, 'kept while the board was busy');
  loop.tick();
  assert.equal(fills.length, 2, 'offered again');
  assert.equal(loop.state.ready.length, 0);
  loop.stop();
});

test('a refused fill un-asks its card once, so it is asked again, but not for ever', async () => {
  const { mod } = fakeModule([{ doc: '1@1', url: 'https://a.example', image: false }]);
  mod.replies = ['the board refused', 'the board refused'];
  const { win, calls } = fakeWindow(() => ok({ title: 'A' }));
  const loop = mountLinkPreviews(mod, { win });
  loop.tick();
  await settle();
  await settle();
  assert.equal(calls.length, 1);
  loop.tick();
  await settle();
  await settle();
  assert.equal(calls.length, 2, 'asked once more');
  loop.tick();
  await settle();
  await settle();
  assert.equal(calls.length, 2, 'and then left alone');
  loop.stop();
});

test('no preview route, or no right to it, stops the loop for the session', async () => {
  for (const status of [404, 401, 403]) {
    const { mod } = fakeModule([
      { doc: '1@1', url: 'https://a.example', image: false },
      { doc: '2@1', url: 'https://b.example', image: false },
    ]);
    const { win, calls } = fakeWindow(() => ({ ok: false, status, json: async () => ({}) }));
    const loop = mountLinkPreviews(mod, { win });
    loop.tick();
    await settle();
    await settle();
    assert.equal(loop.state.off, true, `status ${status}`);
    const asked = calls.length;
    mod.wants = [{ doc: '3@1', url: 'https://c.example', image: false }];
    loop.tick();
    await settle();
    assert.equal(calls.length, asked, `nothing more asked after ${status}`);
    loop.stop();
  }
});

test('a hidden tab asks nothing, and a standalone token travels as a header', async () => {
  const { mod } = fakeModule([{ doc: '1@1', url: 'https://a.example', image: false }]);
  const { win, calls } = fakeWindow(() => ok({}));
  win.document.hidden = true;
  const loop = mountLinkPreviews(mod, { win, token: 'abc' });
  loop.tick();
  await settle();
  assert.equal(calls.length, 0);
  win.document.hidden = false;
  loop.tick();
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer abc');
  assert.ok(!calls[0].url.includes('abc'), 'the token never rides in the address');
  loop.stop();
});

test('at most six requests are out at once', async () => {
  const wants = Array.from({ length: 12 }, (_, i) => ({ doc: `${i}@1`, url: `https://p${i}.example`, image: false }));
  const { mod } = fakeModule(wants);
  const pending = [];
  const { win, calls } = fakeWindow(() => new Promise((resolve) => pending.push(resolve)));
  const loop = mountLinkPreviews(mod, { win });
  for (let i = 0; i < 4; i += 1) {
    loop.tick();
    await settle();
  }
  assert.equal(calls.length, MAX_OUT);
  for (const resolve of pending) resolve(ok({}));
  await settle();
  await settle();
  loop.tick();
  await settle();
  assert.equal(calls.length, MAX_OUT + PER_TICK, 'room again once answers came back');
  loop.stop();
});
