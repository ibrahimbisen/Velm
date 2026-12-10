// `web/fonts.js`: the request side of the machine's faces reaching a tab (QA-4). What a face
// does once loaded is Rust (`vellum_text::fallback`, tested in that crate; the glue in
// `crates/vellum-web/src/text.rs`). This file checks the loop around it with a stand-in module,
// a stand-in `fetch` whose answers wait to be released, and timers that run only when told to.
//
//   node --test web/tests/fonts.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_OUT, MAX_TRIES, RETRY_MS, faceUrl, listUrl, mountFonts, readFaces, readWants } from '../fonts.js';

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const HEBREW = 'aaaaaaaaaaaaaaa1';
const EMOJI = 'bbbbbbbbbbbbbbb2';

/**
 * A window whose timers wait to be run (`runTimers`), and whose `fetch` is answered by `answer`
 * (a function of the address; it may return a promise held open by the test).
 */
function fakeWindow(answer) {
  const calls = [];
  const win = {
    document: { hidden: false },
    timers: [],
    setTimeout(fn, ms) {
      this.timers.push({ fn, ms });
      return this.timers.length;
    },
    clearTimeout() {},
    fetch: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(answer(url));
    },
    /** Runs the timers waiting now (not the ones they set), and lets their work settle. */
    async runTimers() {
      const due = this.timers.splice(0);
      for (const timer of due) timer.fn();
      await settle();
      return due;
    },
  };
  return { win, calls };
}

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) };
}

function file(bytes, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => ({}), arrayBuffer: async () => new Uint8Array(bytes).buffer };
}

/** The board's side: wants handed out once, claims answered once per id, faces recorded. */
function fakeModule(wants) {
  const log = { added: [], failed: [], released: [], claimed: [] };
  const claimed = new Set();
  const mod = {
    wants,
    addAnswer: true,
    velm_font_wants() {
      const now = this.wants;
      this.wants = [];
      return JSON.stringify(now);
    },
    velm_font_claim(id) {
      log.claimed.push(id);
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    velm_font_add(bytes, drawn) {
      log.added.push({ bytes: Array.from(bytes), drawn });
      return this.addAnswer;
    },
    velm_font_failed(chars, bold) {
      log.failed.push({ chars, bold });
    },
    velm_font_release(id) {
      claimed.delete(id);
      log.released.push(id);
    },
  };
  return { mod, log };
}

/** The two routes as velmd answers them: Hebrew by Arial, emoji by a drawn face. */
function velmd(url) {
  if (url.includes('/api/v1/fonts?')) {
    const chars = decodeURIComponent(/chars=([^&]*)/.exec(url)[1]);
    const faces = [];
    if (/[֐-׿]/.test(chars)) faces.push({ id: HEBREW, family: 'Arial', weight: 400, italic: false, drawn: false, bytes: 3 });
    if (/\p{Extended_Pictographic}/u.test(chars)) faces.push({ id: EMOJI, family: 'Apple Color Emoji', weight: 400, italic: false, drawn: true, bytes: 2 });
    return json({ faces });
  }
  if (url.endsWith(`/api/v1/fonts/${HEBREW}`)) return file([1, 2, 3]);
  if (url.endsWith(`/api/v1/fonts/${EMOJI}`)) return file([9, 8]);
  return json({}, 404);
}

test('the addresses: characters encoded, the weight as 0 or 1, the API root without its slash', () => {
  assert.equal(listUrl('http://127.0.0.1:9/', 'שלום 😀&', true), `http://127.0.0.1:9/api/v1/fonts?chars=${encodeURIComponent('שלום 😀&')}&bold=1`);
  assert.equal(listUrl('', 'ก', false), `/api/v1/fonts?chars=${encodeURIComponent('ก')}&bold=0`);
  assert.equal(faceUrl('http://127.0.0.1:9', HEBREW), `http://127.0.0.1:9/api/v1/fonts/${HEBREW}`);
});

test('readWants keeps only requests with characters; readFaces only ids the face route takes', () => {
  assert.deepEqual(readWants('[{"chars":"שלום","bold":false},{"chars":"","bold":true},{"bold":true},"x",{"chars":"漢","bold":1}]'), [
    { chars: 'שלום', bold: false },
    { chars: '漢', bold: false },
  ]);
  assert.deepEqual(readWants('not json'), []);
  assert.deepEqual(readWants('{"chars":"x"}'), []);
  assert.deepEqual(
    readFaces({ faces: [
      { id: HEBREW, family: 'Arial', drawn: false, bytes: 10 },
      { id: '../../etc/passwd', drawn: false },
      { id: 'ABCDEFABCDEFABCD', drawn: false },
      { id: EMOJI, family: 7, drawn: 'yes' },
    ] }),
    [
      { id: HEBREW, family: 'Arial', drawn: false, bytes: 10 },
      { id: EMOJI, family: '', drawn: false, bytes: 0 },
    ],
  );
  assert.deepEqual(readFaces(null), []);
  assert.deepEqual(readFaces({ faces: 'x' }), []);
});

test('no loop without the board\'s font exports or a fetch', () => {
  const { win } = fakeWindow(velmd);
  assert.equal(mountFonts({}, { win }), null);
  assert.equal(mountFonts(null, { win }), null);
  assert.equal(mountFonts(fakeModule([]).mod, { win: { setTimeout() {}, clearTimeout() {} } }), null);
});

test('a want is listed, each new face fetched once and loaded with its drawn flag', async () => {
  const { mod, log } = fakeModule([{ chars: 'שלום😀', bold: false }]);
  const { win, calls } = fakeWindow(velmd);
  const loop = mountFonts(mod, { apiBase: 'http://127.0.0.1:9/', win });
  await win.runTimers();
  await settle();
  assert.deepEqual(calls.map((call) => call.url), [
    `http://127.0.0.1:9/api/v1/fonts?chars=${encodeURIComponent('שלום😀')}&bold=0`,
    `http://127.0.0.1:9/api/v1/fonts/${HEBREW}`,
    `http://127.0.0.1:9/api/v1/fonts/${EMOJI}`,
  ]);
  assert.equal(calls[0].init.cache, 'no-store', 'the list is asked fresh');
  assert.deepEqual(log.added, [{ bytes: [1, 2, 3], drawn: false }, { bytes: [9, 8], drawn: true }]);
  assert.deepEqual(loop.state.loaded.map((face) => [face.id, face.drawn, face.bytes]), [[HEBREW, false, 3], [EMOJI, true, 2]]);

  // The same characters in bold name the same faces: claimed already, so not fetched again.
  mod.wants = [{ chars: 'ש', bold: true }];
  await win.runTimers();
  await settle();
  assert.equal(calls.length, 4);
  assert.match(calls[3].url, /bold=1$/);
  assert.equal(log.added.length, 2);
  loop.stop();
});

test('a Latin board asks nothing; a standalone page sends its token', async () => {
  const { mod } = fakeModule([]);
  const { win, calls } = fakeWindow(velmd);
  const loop = mountFonts(mod, { win, token: 'secret' });
  await win.runTimers();
  await win.runTimers();
  assert.equal(calls.length, 0);
  mod.wants = [{ chars: 'ש', bold: false }];
  await win.runTimers();
  await settle();
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer secret');
  loop.stop();
});

test(`at most ${MAX_OUT} requests are out at once`, async () => {
  const wants = ['ש', 'ث', 'ก', 'क', '漢'].map((chars) => ({ chars, bold: false }));
  const { mod } = fakeModule(wants);
  const held = [];
  let out = 0;
  let most = 0;
  const { win, calls } = fakeWindow(() => {
    out += 1;
    most = Math.max(most, out);
    return new Promise((resolve) => held.push(() => {
      out -= 1;
      resolve(json({ faces: [] }));
    }));
  });
  const loop = mountFonts(mod, { win });
  await win.runTimers();
  assert.equal(calls.length, MAX_OUT);
  while (held.length) {
    held.shift()();
    await settle();
  }
  assert.equal(calls.length, 5, 'every want is asked in the end');
  assert.equal(most, MAX_OUT);
  loop.stop();
});

test('no fonts route (404) or no right to it (401, 403): the loop stops asking', async () => {
  for (const status of [404, 401, 403]) {
    const { mod } = fakeModule([{ chars: 'ש', bold: false }]);
    const { win, calls } = fakeWindow(() => json({}, status));
    const loop = mountFonts(mod, { win });
    await win.runTimers();
    await settle();
    assert.equal(loop.state.off, true, `${status} stops the loop`);
    mod.wants = [{ chars: 'ث', bold: false }];
    await win.runTimers();
    await settle();
    assert.equal(calls.length, 1, `${status}: nothing more is asked`);
    loop.stop();
  }
});

test(`a list request that fails for a passing reason is tried ${MAX_TRIES} times, then given back`, async () => {
  const { mod, log } = fakeModule([{ chars: 'ש', bold: false }]);
  const { win, calls } = fakeWindow(() => json({}, 503));
  const loop = mountFonts(mod, { win });
  await win.runTimers(); // the first tick: asked once, refused
  await settle();
  assert.equal(calls.length, 1);
  const waits = [];
  for (let i = 0; i < 8 && calls.length < MAX_TRIES; i += 1) {
    const ran = await win.runTimers();
    for (const timer of ran) if (timer.ms !== 250 && timer.ms !== 0) waits.push(timer.ms);
  }
  await win.runTimers();
  assert.equal(calls.length, MAX_TRIES);
  assert.deepEqual(waits.slice(0, MAX_TRIES - 1), [RETRY_MS, RETRY_MS * 2]);
  assert.deepEqual(log.failed, [{ chars: 'ש', bold: false }], 'given back to the board, to be asked again later');
  loop.stop();
});

test('a face that is gone (404) is released with its characters; one the engine cannot read is released', async () => {
  const gone = fakeModule([{ chars: 'ש', bold: false }]);
  const one = fakeWindow((url) => (url.includes('?') ? velmd(url) : json({}, 404)));
  const first = mountFonts(gone.mod, { win: one.win });
  await one.win.runTimers();
  await settle();
  assert.deepEqual(gone.log.released, [HEBREW]);
  assert.deepEqual(gone.log.failed, [{ chars: 'ש', bold: false }]);
  assert.equal(gone.log.added.length, 0);
  first.stop();

  const unreadable = fakeModule([{ chars: 'ש', bold: false }]);
  unreadable.mod.addAnswer = false;
  const two = fakeWindow(velmd);
  const second = mountFonts(unreadable.mod, { win: two.win });
  await two.win.runTimers();
  await settle();
  assert.equal(unreadable.log.added.length, 1);
  assert.deepEqual(unreadable.log.released, [HEBREW]);
  assert.deepEqual(unreadable.log.failed, [], 'the same bytes would fail the same way: not asked again');
  assert.deepEqual(second.state.loaded, []);
  second.stop();
});

test('nothing is asked or fetched while the tab is hidden; it resumes when seen', async () => {
  const { mod, log } = fakeModule([{ chars: 'ש', bold: false }]);
  const { win, calls } = fakeWindow(velmd);
  win.document.hidden = true;
  const loop = mountFonts(mod, { win });
  await win.runTimers();
  await win.runTimers();
  assert.equal(calls.length, 0);
  assert.equal(mod.wants.length, 1, 'the wants stay with the board');
  win.document.hidden = false;
  await win.runTimers();
  await settle();
  assert.equal(log.added.length, 1);
  loop.stop();
});

test('a board module that throws stops the loop for good', async () => {
  const { mod } = fakeModule([]);
  mod.velm_font_wants = () => {
    throw new Error('unreachable');
  };
  const { win, calls } = fakeWindow(velmd);
  const loop = mountFonts(mod, { win });
  await win.runTimers();
  assert.equal(loop.state.live, false);
  assert.equal(win.timers.length, 0, 'no further tick is set');
  assert.equal(calls.length, 0);
});
