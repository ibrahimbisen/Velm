// An export waits for its words' faces before it writes (QA-12): `web/fonts.js` `settle()`, and
// `web/export.js` `prepareGlyphs` and `fontNote` around it. The Rust side — what is asked for and
// what counts as a box — is `crates/vellum-web/tests/export_glyphs.rs`; the whole thing in a
// browser, first export of a fresh board, is `web/tests/e2e.mjs --only export`.
//
//   node --test web/tests/fonts_settle.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_TRIES, RETRY_MS, SETTLE_MS, SETTLE_POLL_MS, mountFonts } from '../fonts.js';
import { FONT_WAIT_MS, exportPng, exportVector, fontNote, prepareGlyphs } from '../export.js';

const HEBREW = 'aaaaaaaaaaaaaaa1';

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * A window whose timers run only when told (`run`, every timer due at or before a time), and
 * whose `fetch` is answered by `answer(url)`, which may return a promise the test holds open.
 */
function fakeWindow(answer) {
  const calls = [];
  const win = {
    document: { hidden: false },
    now: 0,
    timers: new Map(),
    serial: 0,
    setTimeout(fn, ms = 0) {
      this.serial += 1;
      this.timers.set(this.serial, { fn, at: this.now + ms });
      return this.serial;
    },
    clearTimeout(id) {
      this.timers.delete(id);
    },
    fetch: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(answer(url));
    },
    /**
     * Moves the clock to `ms` from now, running each timer due on the way, in order — the work a
     * promise has queued first, as an event loop drains it before the next timer.
     */
    async advance(ms) {
      const end = this.now + ms;
      await flush();
      for (;;) {
        const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        this.timers.delete(id);
        this.now = Math.max(this.now, timer.at);
        timer.fn();
        await flush();
      }
      this.now = end;
      await flush();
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

/** The board's side of the loop: wants handed out once, claims answered once per id. */
function fakeModule(wants = []) {
  const log = { added: 0, failed: [], released: [] };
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
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    velm_font_add() {
      log.added += 1;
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

const hebrewList = () => json({ faces: [{ id: HEBREW, family: 'Arial', weight: 400, italic: false, drawn: false, bytes: 3 }] });

function velmd(url) {
  if (url.includes('/api/v1/fonts?')) return hebrewList();
  if (url.endsWith(`/api/v1/fonts/${HEBREW}`)) return file([1, 2, 3]);
  return json({}, 404);
}

/** Starts the loop on a fake window, its first tick run. */
async function started(mod, answer = velmd, { hidden = false } = {}) {
  const { win, calls } = fakeWindow(answer);
  win.document.hidden = hidden;
  const loop = mountFonts(mod, { apiBase: 'http://127.0.0.1:9', win });
  await win.advance(0);
  return { win, calls, loop };
}

// ───────────────────────────────────────────────────────────────── fonts.js settle()

test('the limits are what the export and its dialog say', () => {
  assert.equal(SETTLE_MS, 30000);
  assert.equal(FONT_WAIT_MS, 30000);
  assert.ok(SETTLE_POLL_MS > 0 && SETTLE_POLL_MS <= 100);
});

test('nothing asked: settled at once, with nothing loaded', async () => {
  const { mod } = fakeModule();
  const { loop } = await started(mod);
  const outcome = await loop.settle();
  assert.deepEqual(outcome, { loaded: 0, failures: [], unmatched: [], ok: true, reason: null });
  assert.equal(loop.state.urgent, 0);
});

test('what the export asked is pulled at once, and the wait ends when its face has come', async () => {
  const { mod, log } = fakeModule();
  const { win, calls, loop } = await started(mod);
  // `velm_export_glyphs` asked between two ticks: the wait does not wait for the next tick.
  mod.wants = [{ chars: 'שלום', bold: false }];
  let outcome = null;
  const waiting = loop.settle().then((answer) => (outcome = answer));
  await flush();
  assert.equal(calls.length >= 1, true, 'asked at once');
  assert.match(calls[0].url, /fonts\?chars=/);
  assert.equal(outcome, null, 'still waiting while the face is fetched');
  await win.advance(SETTLE_POLL_MS);
  await waiting;
  assert.deepEqual(outcome, { loaded: 1, failures: [], unmatched: [], ok: true, reason: null });
  assert.equal(log.added, 1);
  assert.equal(loop.state.urgent, 0);
});

test('a face held up by a slow answer is waited for, and progress is told', async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { mod } = fakeModule([{ chars: 'שלום', bold: false }]);
  const { win, loop } = await started(mod, (url) => (url.endsWith(HEBREW) ? held : velmd(url)));
  const told = [];
  let outcome = null;
  const waiting = loop.settle({ onProgress: (progress) => told.push(progress) }).then((answer) => (outcome = answer));
  await win.advance(SETTLE_POLL_MS * 5);
  assert.equal(outcome, null);
  assert.ok(told.length > 0 && told.every((progress) => progress.pending >= 1 && progress.loaded === 0), JSON.stringify(told));
  release(file([1, 2, 3]));
  await flush();
  await win.advance(SETTLE_POLL_MS);
  await waiting;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.loaded, 1);
});

test('a request that fails every try is reported by name, as unreachable', async () => {
  const { mod, log } = fakeModule([{ chars: 'שלום', bold: false }]);
  const { win, calls, loop } = await started(mod, () => Promise.reject(new TypeError('Failed to fetch')));
  let outcome = null;
  const waiting = loop.settle().then((answer) => (outcome = answer));
  // The tries, the waits between them doubling: 2 s, then 4 s.
  await win.advance(RETRY_MS * 2 ** (MAX_TRIES - 1) * 2);
  await waiting;
  assert.equal(calls.length, MAX_TRIES);
  assert.deepEqual(outcome, {
    loaded: 0,
    failures: [{ chars: 'שלום', bold: false, why: 'unreachable' }],
    unmatched: [],
    ok: false,
    reason: 'failed',
  });
  assert.deepEqual(log.failed, [{ chars: 'שלום', bold: false }], 'the board may ask for them again');
});

test('a server with no fonts route, or none for this tab, ends the wait at once and says which', async () => {
  for (const [status, off] of [[404, 'missing'], [403, 'refused'], [401, 'refused']]) {
    const { mod } = fakeModule([{ chars: 'שלום', bold: false }]);
    const { win, loop } = await started(mod, () => json({}, status));
    const waiting = loop.settle();
    await win.advance(SETTLE_POLL_MS);
    const outcome = await waiting;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'off', String(status));
    assert.equal(outcome.off, off, String(status));
    // And a later wait does not wait at all.
    const again = await loop.settle();
    assert.equal(again.reason, 'off');
  }
});

test('a face whose file changed since it was listed is a failure the export can ask again for', async () => {
  const { mod } = fakeModule();
  const { win, loop } = await started(mod, (url) => (url.endsWith(HEBREW) ? json({}, 404) : velmd(url)));
  mod.wants = [{ chars: 'שלום', bold: false }];
  const waiting = loop.settle();
  await win.advance(SETTLE_POLL_MS);
  const outcome = await waiting;
  assert.equal(outcome.reason, 'failed');
  assert.deepEqual(outcome.failures.map((failure) => failure.why), ['changed']);
});

test('a face the engine cannot read is a failure, and the characters no face has are listed', async () => {
  const { mod } = fakeModule();
  mod.addAnswer = false;
  const answer = (url) => (url.includes(encodeURIComponent('\u{1FAE9}')) ? json({ faces: [] }) : velmd(url));
  const { win, loop } = await started(mod, answer);
  mod.wants = [{ chars: 'שלום', bold: false }, { chars: '\u{1FAE9}', bold: false }];
  const waiting = loop.settle();
  await win.advance(SETTLE_POLL_MS * 2);
  const outcome = await waiting;
  assert.equal(outcome.reason, 'failed');
  assert.deepEqual(outcome.failures, [{ chars: 'שלום', bold: false, why: 'unreadable' }]);
  assert.deepEqual(outcome.unmatched, [{ chars: '\u{1FAE9}', bold: false }]);
});

test('what failed before the wait began is not this wait\'s failure', async () => {
  const { mod } = fakeModule([{ chars: 'שלום', bold: false }]);
  const { loop } = await started(mod, (url) => (url.endsWith(HEBREW) ? json({}, 404) : velmd(url)));
  assert.equal(loop.state.failures.length, 1, 'the first tick fetched and failed');
  const outcome = await loop.settle();
  assert.deepEqual(outcome, { loaded: 0, failures: [], unmatched: [], ok: true, reason: null });
});

test('an empty list is an answer, not a failure: the characters are listed as unmatched', async () => {
  const { mod } = fakeModule();
  const { win, loop } = await started(mod, () => json({ faces: [] }));
  mod.wants = [{ chars: '\u{1FAE9}', bold: false }];
  const waiting = loop.settle();
  await win.advance(SETTLE_POLL_MS);
  const outcome = await waiting;
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.unmatched, [{ chars: '\u{1FAE9}', bold: false }]);
});

test('the wait has a limit: an answer that never comes ends it as a timeout', async () => {
  const { mod } = fakeModule([{ chars: 'שלום', bold: false }]);
  const { win, loop } = await started(mod, () => new Promise(() => {}));
  let outcome = null;
  const waiting = loop.settle({ timeout: 1000 }).then((answer) => (outcome = answer));
  await win.advance(999);
  assert.equal(outcome, null);
  await win.advance(1);
  await waiting;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'timeout');
  assert.equal(outcome.pending, 1);
  assert.equal(loop.state.urgent, 0);
  assert.equal([...win.timers.values()].some((timer) => timer.at - win.now === SETTLE_POLL_MS), false, 'no look left behind');
});

test('a cancel ends the wait with an AbortError', async () => {
  const { mod } = fakeModule([{ chars: 'שלום', bold: false }]);
  const { loop } = await started(mod, () => new Promise(() => {}));
  const controller = new AbortController();
  const waiting = loop.settle({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, (error) => error.name === 'AbortError');
  assert.equal(loop.state.urgent, 0);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(loop.settle({ signal: aborted.signal }), (error) => error.name === 'AbortError');
  assert.equal(loop.state.urgent, 0);
});

test('a tab behind another still fetches what its export waits for, and only then', async () => {
  const { mod } = fakeModule();
  const { win, calls, loop } = await started(mod, velmd, { hidden: true });
  mod.wants = [{ chars: 'שלום', bold: false }];
  await win.advance(1000);
  assert.equal(calls.length, 0, 'a hidden tab asks nothing by itself');
  const waiting = loop.settle();
  await win.advance(SETTLE_POLL_MS);
  const outcome = await waiting;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.loaded, 1);
  assert.equal(loop.state.urgent, 0);
});

test('a board that stops answering ends the wait as stopped', async () => {
  const { mod } = fakeModule();
  const { loop } = await started(mod);
  mod.velm_font_wants = () => {
    throw new Error('unreachable executed');
  };
  const outcome = await loop.settle();
  assert.equal(outcome.reason, 'stopped');
});

// ───────────────────────────────────────────────────────────────── export.js prepareGlyphs

/**
 * A board module that answers `velm_export_glyphs` as `download/raster.rs` does: the ask pass
 * `{wanted, asked}`, the check pass `{boxes}` — `boxes` given per check, in order.
 */
function glyphModule({ wanted = '', boxes = [''], busy = 0 } = {}) {
  const calls = [];
  let checks = 0;
  let busyLeft = busy;
  return {
    calls,
    velm_export_glyphs(raw) {
      const options = JSON.parse(raw);
      calls.push(options);
      if (busyLeft > 0) {
        busyLeft -= 1;
        return JSON.stringify({ ok: false, error: 'busy' });
      }
      if (options.ask) return JSON.stringify({ ok: true, texts: 3, wanted, asked: wanted !== '', boxes: '' });
      const answer = boxes[Math.min(checks, boxes.length - 1)];
      checks += 1;
      return JSON.stringify({ ok: true, texts: 3, wanted, asked: false, boxes: answer });
    },
  };
}

/** A font loop whose waits answer `outcomes` in order. */
function fakeFonts(...outcomes) {
  const waits = [];
  return {
    waits,
    settle(options) {
      waits.push(options);
      return Promise.resolve(outcomes[Math.min(waits.length - 1, outcomes.length - 1)]);
    },
  };
}

const fast = { setTimeout: (fn) => setTimeout(fn, 0) };

test('a build without the export has nothing to prepare', async () => {
  assert.deepEqual(await prepareGlyphs({}, {}, { win: fast }), { boxes: '', reason: null, waited: false, checked: false });
});

test('a Latin board: one look to ask, nothing to wait for, one look to check', async () => {
  const mod = glyphModule();
  const fonts = fakeFonts();
  const glyphs = await prepareGlyphs(mod, { scope: 'selection', format: 'pdf' }, { win: fast, fonts });
  assert.deepEqual(glyphs, { boxes: '', reason: null, waited: false, checked: true });
  assert.deepEqual(mod.calls, [
    { scope: 'selection', format: 'pdf', ask: true },
    { scope: 'selection', format: 'pdf', ask: false },
  ]);
  assert.equal(fonts.waits.length, 0);
});

test('faces asked for are waited for before the check, with the limit and the cancel handed on', async () => {
  const mod = glyphModule({ wanted: 'של', busy: 2 });
  const fonts = fakeFonts({ ok: true, reason: null, loaded: 1, failures: [], unmatched: [] });
  const controller = new AbortController();
  const told = [];
  const glyphs = await prepareGlyphs(mod, {}, {
    win: fast, fonts, timeout: 1234, signal: controller.signal, onProgress: (progress) => told.push(progress),
  });
  assert.deepEqual(glyphs, { boxes: '', reason: null, waited: true, checked: true });
  assert.equal(fonts.waits.length, 1);
  assert.equal(fonts.waits[0].timeout, 1234);
  assert.equal(fonts.waits[0].signal, controller.signal);
  assert.deepEqual(told[0], { phase: 'fonts', done: 0, total: 0 });
  fonts.waits[0].onProgress({ loaded: 1, pending: 2 });
  assert.deepEqual(told.at(-1), { phase: 'fonts', done: 1, total: 3 });
  assert.deepEqual(mod.calls.map((call) => call.ask), [true, true, true, false], 'a busy board is waited out');
});

test('boxes left are named with why: no face, a failure, the limit, a server without fonts, no loop', async () => {
  const cases = [
    [{ ok: true, reason: null, failures: [] }, 'none'],
    [{ ok: false, reason: 'failed', failures: [{ chars: 'ש', bold: false, why: 'unreachable' }] }, 'failed'],
    [{ ok: false, reason: 'timeout', failures: [], pending: 1 }, 'timeout'],
    [{ ok: false, reason: 'off', off: 'missing', failures: [] }, 'missing'],
    [{ ok: false, reason: 'off', off: 'refused', failures: [] }, 'refused'],
    [{ ok: false, reason: 'stopped', failures: [] }, 'stopped'],
  ];
  for (const [outcome, reason] of cases) {
    const glyphs = await prepareGlyphs(glyphModule({ wanted: 'ש', boxes: ['ש'] }), {}, { win: fast, fonts: fakeFonts(outcome) });
    assert.deepEqual(glyphs, { boxes: 'ש', reason, waited: true, checked: true }, reason);
  }
  const alone = await prepareGlyphs(glyphModule({ wanted: 'ש', boxes: ['ש'] }), {}, { win: fast, fonts: null });
  assert.deepEqual(alone, { boxes: 'ש', reason: 'no-loop', waited: true, checked: true });
  // `window.velmFonts` when none is handed in.
  const win = { ...fast, velmFonts: fakeFonts({ ok: true, reason: null, failures: [] }) };
  const found = await prepareGlyphs(glyphModule({ wanted: 'ש' }), {}, { win });
  assert.equal(win.velmFonts.waits.length, 1);
  assert.equal(found.boxes, '');
});

test('a face whose file changed is asked for once more, within the same limit', async () => {
  const changed = { ok: false, reason: 'failed', failures: [{ chars: 'ש', bold: false, why: 'changed' }] };
  const fonts = fakeFonts(changed, { ok: true, reason: null, failures: [] });
  const mod = glyphModule({ wanted: 'ש' });
  const glyphs = await prepareGlyphs(mod, {}, { win: fast, fonts, timeout: 5000 });
  assert.deepEqual(glyphs, { boxes: '', reason: null, waited: true, checked: true });
  assert.equal(fonts.waits.length, 2);
  assert.ok(fonts.waits[1].timeout <= 5000 && fonts.waits[1].timeout > 0);
  assert.deepEqual(mod.calls.map((call) => call.ask), [true, true, false]);
});

test('a cancelled export stops before its check', async () => {
  const controller = new AbortController();
  const fonts = {
    settle() {
      controller.abort();
      return Promise.resolve({ ok: true, reason: null, failures: [] });
    },
  };
  await assert.rejects(
    prepareGlyphs(glyphModule({ wanted: 'ש' }), {}, { win: fast, fonts, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
});

test('a PNG waits for its faces before it plans, and says what is left', async () => {
  const order = [];
  const mod = glyphModule({ wanted: 'ש', boxes: ['ש'] });
  const ask = mod.velm_export_glyphs.bind(mod);
  Object.assign(mod, {
    velm_export_glyphs(raw) {
      order.push(`glyphs:${JSON.parse(raw).ask}`);
      return ask(raw);
    },
    velm_raster_plan() {
      order.push('plan');
      return JSON.stringify({ ok: true, width: 1, height: 1, columns: 1, rows: 1, tile: [1, 1], tiles: 1 });
    },
    velm_raster_tile_pictures: () => '[]',
    velm_raster_render() {
      order.push('render');
      return '';
    },
    velm_raster_read: async () => new Uint8Array([255, 255, 255, 255]),
    velm_raster_end() {},
  });
  const fonts = {
    settle() {
      order.push('settle');
      return Promise.resolve({ ok: false, reason: 'timeout', failures: [], pending: 1 });
    },
  };
  const result = await exportPng(mod, { scope: 'board', scale: 1, background: 'white' }, { win: fast, fonts });
  assert.deepEqual(order, ['glyphs:true', 'settle', 'glyphs:false', 'plan', 'render']);
  assert.deepEqual(result.glyphs, { boxes: 'ש', reason: 'timeout', waited: true, checked: true });
});

test('an SVG or a PDF waits for its faces before it writes', async () => {
  const order = [];
  const mod = glyphModule({ wanted: 'ש' });
  const ask = mod.velm_export_glyphs.bind(mod);
  Object.assign(mod, {
    velm_export_glyphs(raw) {
      const { format, ask: asking } = JSON.parse(raw);
      order.push(`glyphs:${format}:${asking}`);
      return ask(raw);
    },
    velm_export_info: () => JSON.stringify({ ok: true, frames: 1, pictures: [], wide_text: true }),
    velm_export_file() {
      order.push('write');
      return new Uint8Array([37, 80, 68, 70]);
    },
    velm_export_error: () => '',
    velm_export_clear() {},
  });
  const fonts = {
    settle() {
      order.push('settle');
      return Promise.resolve({ ok: true, reason: null, failures: [] });
    },
  };
  const result = await exportVector(mod, { format: 'pdf', scope: 'board', fonts: true }, { win: fast, fonts });
  assert.deepEqual(order, ['glyphs:pdf:true', 'settle', 'glyphs:pdf:false', 'write']);
  assert.deepEqual(result.glyphs, { boxes: '', reason: null, waited: true, checked: true });
});

// ───────────────────────────────────────────────────────────────── export.js fontNote

test('the note names the characters, how many and why — and nothing when there are none', () => {
  assert.equal(fontNote(null, 'png'), '');
  assert.equal(fontNote({ boxes: '', reason: null }, 'png'), '');
  assert.equal(
    fontNote({ boxes: 'שלם', reason: 'failed' }, 'png', 'Plan.png'),
    '3 characters in Plan.png show as empty boxes, because their fonts could not be fetched from the Velm server: ש ל ם.',
  );
  assert.equal(
    fontNote({ boxes: '\u{1FAE9}', reason: 'none' }, 'pdf', 'Plan.pdf'),
    '1 character in Plan.pdf shows as an empty box, because no font on this computer has it: \u{1FAE9}.',
  );
  assert.equal(
    fontNote({ boxes: 'ก', reason: 'timeout' }, 'png'),
    '1 character shows as an empty box, because its font took too long to arrive: ก.',
  );
  assert.equal(
    fontNote({ boxes: 'אב', reason: 'refused' }, 'svg', 'Plan.svg'),
    '2 characters in Plan.svg had no font while the lines were laid out, because this Velm server refused to hand out fonts, so lines with them may break or fit differently: א ב.',
  );
  const many = 'אבגדהוזחטיכלמנ';
  assert.match(fontNote({ boxes: many, reason: 'missing' }, 'png'), /^14 characters show as empty boxes, because this Velm server does not hand out fonts: א ב ג ד ה ו ז ח ט י כ ל and 2 more\.$/);
  assert.match(fontNote({ boxes: 'א', reason: 'no-loop' }, 'png'), /this page cannot load fonts/);
  // An unknown reason reads as the plainest one.
  assert.match(fontNote({ boxes: 'א', reason: 'odd' }, 'png'), /no font on this computer has it/);
});
