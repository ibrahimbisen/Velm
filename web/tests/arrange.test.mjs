// `web/arrange.js` under `node --test`: the chords, the clipboard envelope, the submenu's rows
// and Save as against a fake server — the parts that need no browser. The menus, the keys and
// the clipboard between two tabs are driven for real in `arrange.e2e.mjs`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HOVER_CLOSE_MS,
  ITEMS_TYPE,
  OWN_CHORDS,
  MAX_PAYLOAD_BYTES,
  PALETTE_IDS,
  PAYLOAD_VERSION,
  chordCommand,
  fromBase64,
  isCaretField,
  isNewer,
  isTypingTarget,
  refusalSentence,
  saveCopy,
  submenuRows,
  toBase64,
  unwrapPayload,
  wrapPayload,
} from '../arrange.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const key = (k, { code = '', meta = false, ctrl = false, shift = false, alt = false } = {}) => ({
  key: k, code, metaKey: meta, ctrlKey: ctrl, shiftKey: shift, altKey: alt,
});

test('the six chords are the desktop\'s, on a Mac and off one', () => {
  const mac = true;
  assert.equal(chordCommand(key(']', { code: 'BracketRight', meta: true }), mac), 'bring_forward');
  assert.equal(chordCommand(key('[', { code: 'BracketLeft', meta: true }), mac), 'send_backward');
  assert.equal(chordCommand(key('g', { code: 'KeyG', meta: true }), mac), 'group');
  assert.equal(chordCommand(key('u', { code: 'KeyU', meta: true, shift: true }), mac), 'ungroup');
  assert.equal(chordCommand(key('U', { code: 'KeyU', meta: true, shift: true }), mac), 'ungroup');
  assert.equal(chordCommand(key('@', { code: 'Digit2', meta: true, shift: true }), mac), 'zoom_to_selection');
  assert.equal(chordCommand(key('S', { code: 'KeyS', meta: true, shift: true }), mac), 'save_as');
  // Off a Mac the modifier is Ctrl, and ⌘ (the Windows key) is not it.
  assert.equal(chordCommand(key('g', { code: 'KeyG', ctrl: true }), false), 'group');
  assert.equal(chordCommand(key('g', { code: 'KeyG', meta: true }), false), null);
  assert.equal(chordCommand(key('g', { code: 'KeyG', ctrl: true }), true), null, 'Ctrl+G on a Mac is not ⌘G');
});

test('chords that are someone else\'s are not taken', () => {
  const mac = true;
  // ⇧⌘] and ⇧⌘[ are tools.js's front and back; ⌥ chords are its Unlock; ⌘S is not bound.
  assert.equal(chordCommand(key('}', { code: 'BracketRight', meta: true, shift: true }), mac), null);
  assert.equal(chordCommand(key('{', { code: 'BracketLeft', meta: true, shift: true }), mac), null);
  assert.equal(chordCommand(key('g', { code: 'KeyG', meta: true, alt: true }), mac), null);
  assert.equal(chordCommand(key('G', { code: 'KeyG', meta: true, shift: true }), mac), null);
  assert.equal(chordCommand(key('u', { code: 'KeyU', meta: true }), mac), null);
  assert.equal(chordCommand(key('s', { code: 'KeyS', meta: true }), mac), null);
  assert.equal(chordCommand(key('2', { code: 'Digit2', meta: true }), mac), null);
  assert.equal(chordCommand(key('g', { code: 'KeyG' }), mac), null, 'a bare G is not a chord');
  assert.equal(chordCommand(null), null);
});

test('the chords and the palette\'s names agree with the desktop\'s command table', async (t) => {
  const table = path.join(HERE, '..', 'commands-table.js');
  if (!fs.existsSync(table)) {
    t.skip('web/commands-table.js (VP-VIEW) is not in this tree');
    return;
  }
  const { COMMANDS } = await import('../commands-table.js');
  const byId = new Map(COMMANDS.map((command) => [command.id, command]));
  const parse = (chord) => {
    const parts = chord.split('+');
    const last = parts.pop();
    const code = last === ']' ? 'BracketRight' : last === '[' ? 'BracketLeft' : /^\d$/.test(last) ? `Digit${last}` : `Key${last}`;
    return key(last.toLowerCase(), { code, meta: true, shift: parts.includes('Shift'), alt: parts.includes('Alt') });
  };
  for (const [name, id] of Object.entries(PALETTE_IDS)) {
    const command = byId.get(name);
    assert.ok(command, `${name} is not a desktop command`);
    if (!command.shortcut) continue;
    const ours = chordCommand(parse(command.shortcut), true);
    // Four of them are bound by tools.js (front, back) — the rest by this file.
    if (id === 'bring_to_front' || id === 'send_to_back') assert.equal(ours, null, `${name} is tools.js's`);
    else assert.equal(ours, id, `${name}'s ${command.shortcut}`);
  }
});

test('the keys the palette is told about are exactly the ones this file listens for', () => {
  const parse = (chord) => {
    const parts = chord.split('+');
    const last = parts.pop();
    const code = last === ']' ? 'BracketRight' : last === '[' ? 'BracketLeft' : /^\d$/.test(last) ? `Digit${last}` : `Key${last}`;
    return key(last.toLowerCase(), { code, meta: true, shift: parts.includes('Shift'), alt: parts.includes('Alt') });
  };
  for (const [id, chord] of Object.entries(OWN_CHORDS)) assert.equal(chordCommand(parse(chord), true), id, chord);
  assert.equal(Object.keys(OWN_CHORDS).length, 6);
  for (const id of Object.keys(OWN_CHORDS)) assert.ok(Object.values(PALETTE_IDS).includes(id), id);
  assert.ok(HOVER_CLOSE_MS > 0 && HOVER_CLOSE_MS < 1000);
});

test('the typing guard lets the caret\'s field through and nothing else', () => {
  const caret = { tagName: 'TEXTAREA', getAttribute: (name) => (name === 'aria-hidden' ? 'true' : null) };
  const find = { tagName: 'INPUT', getAttribute: () => null };
  const note = { tagName: 'TEXTAREA', getAttribute: () => null };
  assert.ok(isTypingTarget(caret) && isTypingTarget(find) && isTypingTarget({ tagName: 'DIV', isContentEditable: true }));
  assert.ok(!isTypingTarget({ tagName: 'CANVAS' }) && !isTypingTarget(null));
  assert.ok(isCaretField(caret, true));
  assert.ok(!isCaretField(caret, false), 'a field whose session ended is not the caret');
  assert.ok(!isCaretField(find, true) && !isCaretField(note, true));
});

test('base64 round-trips every byte, and refuses what is not base64', () => {
  const bytes = new Uint8Array(70_000);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7919) & 0xff;
  assert.deepEqual(fromBase64(toBase64(bytes)), bytes);
  assert.deepEqual(fromBase64(toBase64(new Uint8Array(0))), new Uint8Array(0));
  assert.equal(fromBase64('not base64!'), null);
  assert.equal(fromBase64('abc'), null);
  assert.equal(fromBase64(42), null);
});

test('the clipboard envelope carries its source, time and bytes, and nothing else is read', () => {
  const bytes = new Uint8Array([1, 2, 3, 250]);
  const text = wrapPayload({ source: 'tab:a', at: 1234, bytes });
  const back = unwrapPayload(text);
  assert.equal(back.source, 'tab:a');
  assert.equal(back.at, 1234);
  assert.deepEqual(back.bytes, bytes);
  assert.equal(JSON.parse(text).v, PAYLOAD_VERSION);
  assert.equal(ITEMS_TYPE, 'application/x-velm-items');

  const forged = (patch) => JSON.stringify({ ...JSON.parse(text), ...patch });
  assert.equal(unwrapPayload(''), null);
  assert.equal(unwrapPayload('{'), null);
  assert.equal(unwrapPayload('plain words'), null);
  assert.equal(unwrapPayload(forged({ v: 2 })), null, 'another version');
  assert.equal(unwrapPayload(forged({ kind: 'miro' })), null);
  assert.equal(unwrapPayload(forged({ source: '' })), null);
  assert.equal(unwrapPayload(forged({ at: 'yesterday' })), null);
  assert.equal(unwrapPayload(forged({ board: '' })), null, 'no bytes');
  assert.equal(unwrapPayload(forged({ board: '%%%%' })), null);
  // Past the cap, refused before it is decoded.
  assert.equal(unwrapPayload(text, 3), null);
  assert.equal(unwrapPayload('x'.repeat(Math.ceil(MAX_PAYLOAD_BYTES / 3) * 4 + 1000)), null);
});

test('the latest copy wins, once', () => {
  const held = { source: 'tab:a', at: 100 };
  assert.ok(isNewer({ source: 'tab:b', at: 200 }, held));
  assert.ok(isNewer({ source: 'tab:b', at: 100 }, held), 'a tie between two tabs goes to the arrival');
  assert.ok(!isNewer({ source: 'tab:b', at: 50 }, held));
  assert.ok(!isNewer({ source: 'tab:a', at: 100 }, held), 'the same copy again is not news');
  assert.ok(isNewer({ source: 'tab:b', at: 1 }, null));
  assert.ok(!isNewer({ source: 'tab:b', at: NaN }, null));
});

test('the submenu is the wasm\'s table, greyed with its reasons, separators tidied', () => {
  const menu = {
    rows: [
      { id: 'bring_to_front', label: 'Bring to front', chord: 'Mod+Shift+]' },
      null,
      { id: 'group', label: 'Group', chord: 'Mod+G' },
      { id: 'align_left', label: 'Align left', chord: null },
      null,
      null,
    ],
  };
  const rows = submenuRows(menu, { available: { bring_to_front: null, group: 'Select at least two items' } });
  assert.deepEqual(rows, [
    { id: 'bring_to_front', label: 'Bring to front', chord: 'Mod+Shift+]', reason: null },
    'sep',
    { id: 'group', label: 'Group', chord: 'Mod+G', reason: 'Select at least two items' },
    { id: 'align_left', label: 'Align left', chord: null, reason: null },
  ]);
  assert.deepEqual(submenuRows(null, null), []);
  assert.deepEqual(submenuRows({ rows: [null, null] }, null), []);
});

test('a refusal is the server\'s own words when it gave some', () => {
  assert.equal(refusalSentence(400, 'that name is too long for a board\n', 'Could not rename'), 'Could not rename: That name is too long for a board.');
  assert.equal(refusalSentence(500, '', 'Could not copy the board'), 'Could not copy the board (the server answered 500).');
  assert.equal(refusalSentence(404, '', 'Could not copy the board'), 'Could not copy the board: this server cannot copy boards. Update velmd on it.');
  assert.equal(refusalSentence(403, '<html>', 'X'), 'X: this server did not accept the sign-in.');
});

/** A server that answers the two routes the way `velmd`'s `manage.rs` does. */
function fakeServer({ duplicate = null, rename = null } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const respond = (status, body, json = null) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      json: async () => (json === null ? JSON.parse(body) : json),
    });
    if (url.endsWith('/duplicate')) {
      return duplicate ? duplicate(url, init) : respond(200, JSON.stringify({ id: 'plan-copy', title: 'Plan copy' }));
    }
    if (url.endsWith('/rename')) {
      return rename ? rename(url, init) : respond(200, JSON.stringify({ id: 'plan-copy', title: String(init.body).trim() }));
    }
    return respond(404, 'no such route\n');
  };
  return { fetch, calls };
}

test('Save as flushes, duplicates, then names the copy — and never touches the original\'s name', async () => {
  const order = [];
  const server = fakeServer();
  const made = await saveCopy({
    fetch: (url, init) => {
      order.push(url.split('/').pop());
      return server.fetch(url, init);
    },
    base: 'http://127.0.0.1:9/',
    boardId: 'plan',
    token: 'secret',
    name: '  Plan v2 ',
    flush: async () => {
      order.push('flush');
      return true;
    },
  });
  assert.deepEqual(order, ['flush', 'duplicate', 'rename']);
  assert.deepEqual(made, { id: 'plan-copy', title: 'Plan v2', renamed: true });
  const [duplicate, rename] = server.calls;
  assert.equal(duplicate.url, 'http://127.0.0.1:9/api/v1/boards/plan/duplicate');
  assert.equal(rename.url, 'http://127.0.0.1:9/api/v1/boards/plan-copy/rename', 'the copy is renamed, not the board');
  assert.equal(rename.init.body, 'Plan v2');
  assert.equal(rename.init.method, 'POST');
  assert.equal(duplicate.init.headers.authorization, 'Bearer secret');
  assert.match(rename.init.headers['content-type'], /^text\/plain/);
});

test('Save as with the server\'s own name for the copy does not rename it', async () => {
  const server = fakeServer();
  const made = await saveCopy({ fetch: server.fetch, base: 'http://h/', boardId: 'plan', name: 'Plan copy' });
  assert.equal(server.calls.length, 1);
  assert.deepEqual(made, { id: 'plan-copy', title: 'Plan copy', renamed: true });
});

test('Save as refuses before the server when it should, and says why when the server does', async () => {
  const server = fakeServer();
  await assert.rejects(saveCopy({ fetch: server.fetch, base: 'http://h/', boardId: 'b', name: '   ' }), /needs a name/);
  await assert.rejects(saveCopy({ fetch: server.fetch, base: 'http://h/', boardId: 'b', name: 'x'.repeat(201) }), /too long/);
  await assert.rejects(
    saveCopy({ fetch: server.fetch, base: 'http://h/', boardId: 'b', name: 'n', flush: async () => false }),
    /not reached the server/,
  );
  assert.equal(server.calls.length, 0, 'nothing was sent');

  const refusing = fakeServer({
    duplicate: () => ({ ok: false, status: 400, text: async () => 'there are already too many boards with names like that one\n' }),
  });
  await assert.rejects(
    saveCopy({ fetch: refusing.fetch, base: 'http://h/', boardId: 'b', name: 'n' }),
    /Could not copy the board: There are already too many boards with names like that one\./,
  );
  const down = { fetch: async () => { throw new TypeError('Failed to fetch'); } };
  await assert.rejects(saveCopy({ fetch: down.fetch, base: 'http://h/', boardId: 'b', name: 'n' }), /Could not reach the server/);
});

test('a copy made but not renamed is still the copy, and says what it is called', async () => {
  const server = fakeServer({
    rename: () => ({ ok: false, status: 400, text: async () => 'a board\'s name cannot contain a path separator\n' }),
  });
  const made = await saveCopy({ fetch: server.fetch, base: 'http://h/', boardId: 'plan', name: 'a/b' });
  assert.equal(made.id, 'plan-copy');
  assert.equal(made.renamed, false);
  assert.equal(made.title, 'Plan copy');
  assert.equal(made.why, 'The copy is called “Plan copy”: A board\'s name cannot contain a path separator.');
});
