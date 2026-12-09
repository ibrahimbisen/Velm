// `web/import.js` under `node --test`: recognising a Miro payload in both of its spellings, the
// four routes it talks to (driven against a fake velmd), the order of a ⌘V paste, and the ⌘V
// listener itself on a fake page.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FALLBACK_NAME,
  MAX_NAME,
  cleanName,
  convertPayload,
  createFromPayload,
  importFailure,
  importedSentence,
  isMiroPayload,
  isTyping,
  modifier,
  mountImport,
  parseImportHeader,
  pasteMiro,
  peekPayload,
  uploadArchive,
} from '../import.js';

const RAW = '<span data-meta="<--(miro-data-v1)eyJib2FyZElkIjoiN3QzdkM0SVdmdXM9In0=(/miro-data-v1)-->"></span>';
const ESCAPED = '<span data-meta="&lt;--(miro-data-v1)eyJ9(/miro-data-v1)--&gt;"></span>';
const BASE = 'http://127.0.0.1:7878/';
const fastWin = { setTimeout: (fn) => setTimeout(fn, 0) };

test('a Miro payload is recognised raw and escaped inside an attribute, and nothing else is', () => {
  assert.equal(isMiroPayload(RAW), true);
  assert.equal(isMiroPayload(ESCAPED), true);
  assert.equal(isMiroPayload('<p>miro is a whiteboard</p>'), false);
  assert.equal(isMiroPayload(''), false);
  assert.equal(isMiroPayload(null), false);
});

test('the convert header is read, and a missing or broken one is not an error', () => {
  assert.deepEqual(
    parseImportHeader('{"items":596,"degraded":3,"missing_assets":12,"archive_matched":true,"source_board_id":"7t3vC4IWfus="}'),
    { items: 596, degraded: 3, missing: 12, archiveMatched: true, source: '7t3vC4IWfus=' },
  );
  assert.equal(parseImportHeader(null), null);
  assert.equal(parseImportHeader('{nope'), null);
  assert.deepEqual(parseImportHeader('{}'), { items: 0, degraded: 0, missing: 0, archiveMatched: false, source: null });
});

test('the toast is the desktop’s sentence', () => {
  assert.equal(importedSentence({ items: 596 }), 'Imported 596 items from Miro.');
  assert.equal(importedSentence({ items: 1, missing: 0 }), 'Imported 1 item from Miro.');
  assert.equal(importedSentence({ items: 1200, missing: 12 }), 'Imported 1,200 items from Miro, 12 without their pictures.');
  assert.equal(importedSentence({ items: 5, title: 'Reference Board' }), 'Imported 5 items from Miro into “Reference Board”.');
});

test('a board name is cleaned the way the server keeps it', () => {
  assert.equal(cleanName('  Reference   Board \n'), 'Reference Board');
  assert.equal(cleanName(''), FALLBACK_NAME);
  assert.equal(cleanName(null), FALLBACK_NAME);
  assert.equal(Array.from(cleanName('ü'.repeat(500))).length, MAX_NAME);
});

test('typing targets and the platform’s modifier', () => {
  assert.equal(isTyping({ tagName: 'INPUT' }), true);
  assert.equal(isTyping({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTyping({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTyping({ tagName: 'CANVAS' }), false);
  assert.equal(isTyping(null), false);
  assert.equal(modifier({ platform: 'MacIntel' }), '⌘');
  assert.equal(modifier({ platform: 'iPad' }), '⌘');
  assert.equal(modifier({ platform: 'Win32' }), 'Ctrl+');
});

test('a refusal becomes a sentence, in the server’s words when it gave some', () => {
  assert.equal(importFailure(400, 'that is not a Miro clipboard payload\n'), 'That is not a Miro clipboard payload.');
  assert.match(importFailure(404), /cannot import from Miro yet/);
  assert.match(importFailure(401), /sign-in/);
  assert.match(importFailure(413), /larger/);
});

/** A fake velmd for the import routes, recording every request. */
function fakeVelmd({ convertStatus = 200, peek = { miro: true, board_id: '7t3vC4IWfus=', name: 'Reference Board', widgets: 596 } } = {}) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    const body = init.body;
    requests.push({ url, method: init.method, headers: init.headers, body });
    const { pathname, search } = new URL(url);
    if (pathname === '/api/v1/import/convert') {
      if (convertStatus !== 200) return new Response('that is not a Miro clipboard payload\n', { status: convertStatus });
      return new Response(new Uint8Array([9, 8, 7]), {
        headers: { 'x-velm-import': '{"items":3,"degraded":0,"missing_assets":2,"archive_matched":false,"source_board_id":null}' },
      });
    }
    if (pathname === '/api/v1/import/peek') return new Response(JSON.stringify(peek));
    if (pathname === '/api/v1/archives') {
      return new Response(JSON.stringify({ id: 'abc', boards: [{ name: 'Reference Board', id: '7t3vC4IWfus=' }], bytes: 42 }));
    }
    if (pathname === '/api/v1/import') {
      const title = decodeURIComponent(search.replace(/^\?title=/, ''));
      return new Response(JSON.stringify({ id: 'reference-board', title, items: 596, degraded: 1, assets_recovered: 200, missing_assets: 5 }));
    }
    return new Response('not found\n', { status: 404 });
  };
  return { requests, win: { fetch } };
}

test('the four routes are velmd’s, with the token as a header and never in a URL', async () => {
  const server = fakeVelmd();
  const converted = await convertPayload({ win: server.win, base: BASE, token: 's3cret', html: RAW });
  assert.deepEqual([...converted.bytes], [9, 8, 7]);
  assert.equal(converted.summary.missing, 2);
  const peeked = await peekPayload({ win: server.win, base: BASE, token: null, html: RAW });
  assert.deepEqual(peeked, { miro: true, boardId: '7t3vC4IWfus=', name: 'Reference Board', widgets: 596 });
  const kept = await uploadArchive({ win: server.win, base: BASE, token: null, file: new Blob([new Uint8Array(4)]) });
  assert.deepEqual(kept.boards, [{ name: 'Reference Board', id: '7t3vC4IWfus=' }]);
  const made = await createFromPayload({ win: server.win, base: BASE, token: null, html: RAW, name: 'C++ notes & more' });
  assert.equal(made.title, 'C++ notes & more', 'a plus and an ampersand survive the query string');
  assert.equal(made.missing, 5);

  const [convert, peek, archive, create] = server.requests;
  assert.equal(convert.url, `${BASE}api/v1/import/convert`);
  assert.equal(convert.headers.Authorization, 'Bearer s3cret');
  assert.equal(convert.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.equal(peek.headers.Authorization, undefined);
  assert.equal(archive.headers['Content-Type'], 'application/octet-stream');
  assert.equal(create.url, `${BASE}api/v1/import?title=C%2B%2B%20notes%20%26%20more`);
  assert.ok(server.requests.every((request) => request.method === 'POST'));
  assert.ok(server.requests.every((request) => !request.url.includes('token')));
});

test('a server without peek is not an error: the name falls back', async () => {
  const server = { win: { fetch: async () => new Response('no', { status: 404 }) } };
  assert.equal(await peekPayload({ win: server.win, base: BASE, html: RAW }), null);
});

test('⌘V converts, aims, then pastes — and waits out a busy board', async () => {
  const server = fakeVelmd();
  const order = [];
  let calls = 0;
  const mod = {
    velm_paste_board(bytes) {
      order.push(`paste:${bytes.length}`);
      return ++calls < 2 ? '{"ok":false,"error":"busy"}' : '{"ok":true,"items":3}';
    },
  };
  const done = await pasteMiro(mod, {
    win: { ...fastWin, fetch: (...args) => { order.push('convert'); return server.win.fetch(...args); } },
    base: BASE,
    html: RAW,
    aim: () => order.push('aim'),
  });
  assert.deepEqual(done, { items: 3, missing: 2 });
  assert.deepEqual(order, ['convert', 'aim', 'paste:3', 'paste:3']);
});

test('a refused conversion pastes nothing', async () => {
  const server = fakeVelmd({ convertStatus: 400 });
  let pasted = 0;
  await assert.rejects(
    pasteMiro({ velm_paste_board: () => { pasted += 1; return '{"ok":true,"items":1}'; } }, { win: server.win, base: BASE, html: RAW }),
    /That is not a Miro clipboard payload\./,
  );
  assert.equal(pasted, 0);
});

/** A page just big enough for `mountImport`: a window, a status line, a canvas. */
function fakePage(fetch) {
  const status = { hidden: true, textContent: '' };
  const win = Object.assign(new EventTarget(), {
    CustomEvent,
    fetch,
    setTimeout: (fn) => setTimeout(fn, 0),
    location: { href: 'http://127.0.0.1:7878/index.html?board=b1' },
  });
  const doc = {
    defaultView: win,
    head: { append() {} },
    getElementById: (id) => (id === 'velm-status' ? status : null),
    createElement: () => ({ style: {}, dataset: {} }),
  };
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument: doc,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  });
  return { win, doc, canvas, status };
}

function pasteEvent(html, target = null) {
  const event = new Event('paste', { cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { getData: (type) => (type === 'text/html' ? html : 'plain words') } });
  if (target) Object.defineProperty(event, 'target', { value: target });
  return event;
}

test('the ⌘V listener takes a Miro paste — aimed at the board’s middle — and leaves every other paste alone', async () => {
  const server = fakeVelmd();
  const page = fakePage(server.win.fetch);
  const calls = [];
  const mod = {
    velm_note_paste_aim: (x, y) => calls.push(['aim', x, y]),
    velm_paste_board: (bytes) => {
      calls.push(['paste', bytes.length]);
      return '{"ok":true,"items":3}';
    },
  };
  const mounted = mountImport(mod, { canvas: page.canvas, blobBase: '/api/v1/blobs/', token: null });
  assert.ok(mounted);

  const words = pasteEvent('<p>hello</p>');
  page.win.dispatchEvent(words);
  assert.equal(words.defaultPrevented, false, 'ordinary HTML is left to the board’s own paste');

  const typing = pasteEvent(RAW, { tagName: 'TEXTAREA' });
  page.win.dispatchEvent(typing);
  assert.equal(typing.defaultPrevented, false, 'a paste into a field is the field’s');

  const miro = pasteEvent(ESCAPED);
  page.win.dispatchEvent(miro);
  assert.equal(miro.defaultPrevented, true);
  assert.equal(page.status.textContent, 'Importing from Miro…');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, [['aim', 400, 300], ['paste', 3]]);
  assert.equal(page.status.textContent, 'Imported 3 items from Miro, 2 without their pictures.');
  mounted.unmount();

  const after = pasteEvent(RAW);
  page.win.dispatchEvent(after);
  assert.equal(after.defaultPrevented, false, 'gone after unmount');
});

test('no server behind the page, no import', () => {
  const page = fakePage(async () => new Response(''));
  assert.equal(mountImport({}, { canvas: page.canvas, blobBase: './blobs/' }), null);
});
