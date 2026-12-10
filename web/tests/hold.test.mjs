// `web/pictures.js` `holdInput` (QA-6): what is pasted or dropped while a board opens is held,
// and handed back once the board can take it, or said when it cannot. Never lost in silence.
// The page side (`viewer.js` installing it at boot and releasing it once every listener is
// mounted) is checked in a browser by `web/tests/e2e.mjs`; this file checks the hold itself with
// a stand-in window and stand-in clipboard events.
//
//   node --test web/tests/hold.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { HELD_NOT_TAKEN, HELD_OVERFLOW, NOT_A_PICTURE_DROP, holdInput } from '../pictures.js';

/** A transfer as a paste or a drop carries it: strings by type, and files. */
class FakeTransfer {
  constructor(strings = {}, files = []) {
    this.data = new Map(Object.entries(strings));
    this.files = [...files];
    this.items = { add: (file) => this.files.push(file), [Symbol.iterator]: () => [][Symbol.iterator]() };
  }

  get types() {
    return [...this.data.keys(), ...(this.files.length ? ['Files'] : [])];
  }

  getData(type) {
    return this.data.get(type) ?? '';
  }

  setData(type, value) {
    this.data.set(type, value);
  }
}

/** A window with listeners by type, a document to dispatch replays at, and the two constructors. */
function fakeWindow() {
  const listeners = new Map();
  const win = {
    listeners,
    addEventListener(type, fn, capture = false) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture = false) {
      const list = listeners.get(type) || [];
      const at = list.findIndex((entry) => entry.fn === fn && entry.capture === Boolean(capture));
      if (at >= 0) list.splice(at, 1);
    },
    /** Capture listeners first, then the rest, as at the window; a stop ends it. */
    dispatch(event) {
      const list = [...(listeners.get(event.type) || [])];
      for (const entry of [...list.filter((e) => e.capture), ...list.filter((e) => !e.capture)]) {
        if (event.stopped) break;
        entry.fn(event);
      }
      return event;
    },
    DataTransfer: FakeTransfer,
    ClipboardEvent: class {
      // The made event itself, so its `preventDefault` marks the object the hold reads.
      constructor(type, init) {
        const event = makeEvent(type, { clipboardData: init.clipboardData, target: null });
        event.isReplay = true;
        return event;
      }
    },
  };
  win.document = { dispatchEvent: (event) => win.dispatch(event) };
  return win;
}

function makeEvent(type, fields = {}) {
  const event = {
    type,
    target: { tagName: 'CANVAS' },
    defaultPrevented: false,
    stopped: false,
    ...fields,
  };
  event.preventDefault = () => {
    event.defaultPrevented = true;
  };
  event.stopImmediatePropagation = () => {
    event.stopped = true;
  };
  return event;
}

const paste = (strings, files = [], target = undefined) =>
  makeEvent('paste', { clipboardData: new FakeTransfer(strings, files), ...(target ? { target } : {}) });
const drop = (strings, files, x, y) => makeEvent('drop', { dataTransfer: new FakeTransfer(strings, files), clientX: x, clientY: y });
const picture = (name) => ({ name, type: 'image/png', size: 4 });

test('a paste outside a field is claimed before any other listener and kept, every type of it', () => {
  const win = fakeWindow();
  const said = [];
  const hold = holdInput(win, { say: (m) => said.push(m) });
  let later = 0;
  win.addEventListener('paste', () => (later += 1), true); // a listener mounted since, in capture too
  win.addEventListener('paste', () => (later += 1));
  const event = win.dispatch(paste({ 'text/plain': 'hello', 'text/html': '<b>hello</b>' }, [picture('a.png')]));
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.stopped, true);
  assert.equal(later, 0, 'nobody else acts on it now');
  assert.equal(hold.size, 1);
  assert.equal(hold.mode, 'holding');
  assert.deepEqual(said, []);
});

test('a paste into a field, an empty paste and one already taken are left alone', () => {
  const win = fakeWindow();
  const hold = holdInput(win);
  for (const target of [{ tagName: 'INPUT' }, { tagName: 'textarea' }, { tagName: 'DIV', isContentEditable: true }]) {
    const event = win.dispatch(paste({ 'text/plain': 'typed' }, [], target));
    assert.equal(event.defaultPrevented, false, `a paste into ${target.tagName} is the field's`);
  }
  assert.equal(win.dispatch(paste({ 'text/plain': '   \n' })).defaultPrevented, false, 'blank words are no paste');
  assert.equal(win.dispatch(paste({})).defaultPrevented, false);
  const taken = paste({ 'text/plain': 'x' });
  taken.defaultPrevented = true;
  assert.equal(win.dispatch(taken).stopped, false);
  assert.equal(hold.size, 0);
});

test('drops: a picture or an address is kept where it fell; another file is claimed and said', () => {
  const win = fakeWindow();
  const said = [];
  const hold = holdInput(win, { say: (m) => said.push(m) });
  const over = win.dispatch(makeEvent('dragover', { dataTransfer: { dropEffect: 'none' } }));
  assert.equal(over.defaultPrevented, true, 'dragover prevented, or the browser opens the file');
  assert.equal(over.dataTransfer.dropEffect, 'copy');
  assert.equal(win.dispatch(drop({}, [picture('p.png')], 10, 20)).defaultPrevented, true);
  assert.equal(win.dispatch(drop({ 'text/uri-list': 'https://example.com/a\n' }, [], 30, 40)).defaultPrevented, true);
  const pdf = win.dispatch(drop({}, [{ name: 'a.pdf', type: 'application/pdf', size: 3 }], 0, 0));
  assert.equal(pdf.defaultPrevented, true, 'claimed: a page that leaves it is replaced by the file');
  assert.deepEqual(said, [NOT_A_PICTURE_DROP]);
  assert.equal(hold.size, 2);
});

test('release hands back in order: pastes as the same paste again, drops to `drop`, each after `idle`', async () => {
  const win = fakeWindow();
  const said = [];
  const hold = holdInput(win, { say: (m) => said.push(m) });
  const file = picture('shot.png');
  win.dispatch(paste({ 'text/plain': 'first', 'text/html': '<i>first</i>' }));
  win.dispatch(drop({}, [file], 5, 6));
  win.dispatch(paste({ 'text/plain': '' }, [file]));
  win.dispatch(drop({ 'text/uri-list': 'https://example.com/' }, [], 7, 8));

  const seen = [];
  // The board's own listener, mounted while the hold was on.
  win.addEventListener('paste', (event) => {
    seen.push(['paste', event.isReplay === true, event.clipboardData.getData('text/plain'),
      event.clipboardData.getData('text/html'), event.clipboardData.files.length]);
    event.preventDefault();
  });
  let busy = 0;
  await hold.release({
    drop: (record) => {
      seen.push(['drop', record.picture ? record.picture.name : record.link, record.x, record.y]);
      return true;
    },
    idle: async () => {
      busy += 1;
      seen.push(['idle']);
    },
  });
  assert.deepEqual(seen, [
    ['idle'], ['paste', true, 'first', '<i>first</i>', 0],
    ['idle'], ['drop', 'shot.png', 5, 6],
    ['idle'], ['paste', true, '', '', 1],
    ['idle'], ['drop', 'https://example.com/', 7, 8],
  ]);
  assert.equal(busy, 4);
  assert.deepEqual(said, [], 'everything was taken');
  assert.equal(hold.mode, 'released');
  assert.equal(hold.size, 0);
  // The hold no longer listens: a paste now goes straight to the board.
  const after = win.dispatch(paste({ 'text/plain': 'now' }));
  assert.equal(after.stopped, false);
  assert.equal(seen.at(-1)[2], 'now');
});

test('what nothing takes on release is said once; what was over the limit is said too', async () => {
  const win = fakeWindow();
  const said = [];
  const hold = holdInput(win, { say: (m) => said.push(m), limit: 2 });
  for (const words of ['a', 'b', 'c']) win.dispatch(paste({ 'text/plain': words }));
  assert.equal(hold.size, 2);
  await hold.release();
  assert.deepEqual(said, [`${HELD_NOT_TAKEN} ${HELD_OVERFLOW}`]);
  // A second release does nothing.
  await hold.release();
  assert.equal(said.length, 1);
});

test('refuse with a sentence: said for what was held, and for every later paste or drop', () => {
  const win = fakeWindow();
  const said = [];
  const hold = holdInput(win, { say: (m) => said.push(m) });
  win.dispatch(paste({ 'text/plain': 'early' }));
  hold.refuse('This board cannot be edited.');
  assert.deepEqual(said, ['This board cannot be edited.']);
  assert.equal(hold.mode, 'refusing');
  const later = win.dispatch(paste({ 'text/plain': 'later' }));
  assert.equal(later.defaultPrevented, true);
  const dropped = win.dispatch(drop({}, [picture('p.png')], 1, 1));
  assert.equal(dropped.defaultPrevented, true, 'not opened by the browser in place of the board');
  assert.deepEqual(said, ['This board cannot be edited.', 'This board cannot be edited.', 'This board cannot be edited.']);
  // A field still takes its own paste.
  assert.equal(win.dispatch(paste({ 'text/plain': 'typed' }, [], { tagName: 'INPUT' })).defaultPrevented, false);
  // Nothing changes it now.
  hold.refuse(null);
  assert.equal(hold.mode, 'refusing');
});

test('refuse with no sentence (the board did not open): the listeners go, quietly', () => {
  const win = fakeWindow();
  const said = [];
  const hold = holdInput(win, { say: (m) => said.push(m) });
  const warn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    win.dispatch(paste({ 'text/plain': 'early' }));
    hold.refuse(null);
  } finally {
    console.warn = warn;
  }
  assert.equal(hold.mode, 'off');
  assert.deepEqual(said, []);
  assert.equal(warned.length, 1, 'the console says what was not added');
  for (const type of ['paste', 'dragover', 'drop']) assert.equal((win.listeners.get(type) || []).length, 0, `${type} listener removed`);
});

test('an engine that will not carry data on a made paste answers "not taken", never an empty paste', async () => {
  const win = fakeWindow();
  win.ClipboardEvent = class {
    constructor(type) {
      return makeEvent(type, { clipboardData: null });
    }
  };
  const said = [];
  const hold = holdInput(win, { say: (m) => said.push(m) });
  win.dispatch(paste({ 'text/plain': 'x' }));
  let reached = 0;
  win.addEventListener('paste', () => (reached += 1));
  await hold.release();
  assert.equal(reached, 0);
  assert.deepEqual(said, [HELD_NOT_TAKEN]);
});
