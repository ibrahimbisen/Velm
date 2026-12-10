// VP-VIEW's pure parts under `node --test`: the command table and its availability rules (held
// to the desktop's own answers by a fixture `crates/vellum-ui/tests/web_commands.rs` writes),
// the palette's matching, the chords, the shortcut sheet, the settings store and the start view
// against a stand-in server, presentation's stepping and keys, and the minimap's helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  COMMANDS,
  MENUS,
  MENU_ORDER,
  NOT_HERE,
  TOOLS,
  VERSION,
  WEB_KEYS,
  aboutText,
  availability,
  byId,
  chordMatches,
  commandHandler,
  fuzzyScore,
  labelWith,
  matchesWords,
  nativeAvailability,
  nextEnabled,
  registerCommand,
  searchCommands,
  shortcutSections,
  trail,
  webKeys,
} from '../commands.js';
import { DEFAULTS, createSettings, isSettingChange, readValues, settingsMessage, settingsSchema } from '../settings.js';
import { addressChoosesCamera, cameraFromReport, createStartView, readCamera } from '../startview.js';
import { keyAction, readDeck, stepSlide, NO_FRAMES } from '../present.js';
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, readMapView, roomForMap } from '../minimap.js';
import { boardContext } from '../board-extras.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/command-availability.json', import.meta.url), 'utf8'));
const label = (spec) => spec;

// ─────────────────────────────────────────────────────────── the table

test('the table holds every desktop command once, in four menus', () => {
  assert.equal(COMMANDS.length, 60);
  assert.deepEqual([...MENUS], ['Board', 'Edit', 'View', 'Preferences']);
  const ids = new Set(COMMANDS.map((command) => command.id));
  assert.equal(ids.size, COMMANDS.length);
  const ordered = Object.values(MENU_ORDER).flat().map(([id]) => id);
  assert.deepEqual([...ordered].sort(), [...ids].sort(), 'every command is in exactly one menu order');
  assert.equal(byId('CommandPalette').label, 'Commands…');
  assert.equal(byId('CommandPalette').shortcut, 'Mod+K');
  assert.equal(byId('ExportPng').sub, 'Export');
  assert.equal(TOOLS.find((tool) => tool.id === 'Connector').alternate, 'L');
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
});

test('the gates answer exactly what Command::availability answers, reason for reason', () => {
  assert.ok(fixture.cases.length > 60);
  for (const { context, answers } of fixture.cases) {
    for (const command of COMMANDS) {
      assert.equal(nativeAvailability(command, context), answers[command.id], `${command.id} in ${JSON.stringify(context)}`);
    }
  }
});

test('a command nobody runs here is greyed, and a registrant can say why not', () => {
  const ctx = { ...fixture.cases.at(-1).context };
  const command = byId('Group');
  assert.equal(availability(command, ctx, null), NOT_HERE);
  assert.equal(availability(command, ctx, { run() {} }), true);
  assert.equal(availability(command, ctx, { run() {}, available: () => 'Not today' }), 'Not today');
  assert.equal(availability(command, ctx, { run() {}, available: () => false }), NOT_HERE);
  // The desktop's reason comes first, before the page's.
  assert.equal(availability(command, { ...ctx, selected: 1 }, { run() {}, available: () => 'Not today' }), 'Select at least two items');
});

test('registering replaces, and removing takes only its own registration back', () => {
  const first = registerCommand('About', { run: () => 'first' });
  const second = registerCommand('About', { run: () => 'second' });
  assert.equal(commandHandler('About').run(), 'second');
  first();
  assert.equal(commandHandler('About').run(), 'second', 'a stale remover does not remove the newer one');
  second();
  assert.equal(commandHandler('About'), null);
  assert.equal(typeof registerCommand('NoSuchCommand', { run() {} }), 'function');
  assert.equal(commandHandler('NoSuchCommand'), null, 'an id the table does not have is refused');
});

// ─────────────────────────────────────────────────────────── the palette

test('the desktop’s match: every word in the label or the menu trail', () => {
  assert.ok(matchesWords(byId('ExportPdf'), 'export pdf'));
  assert.ok(matchesWords(byId('ExportPdf'), 'BOARD pdf'), 'case-insensitive, menu included');
  assert.ok(!matchesWords(byId('ExportPdf'), 'pdf svg'));
  const view = COMMANDS.filter((command) => matchesWords(command, 'view'));
  assert.ok(view.some((command) => command.id === 'ZoomIn'), '"view" finds the zoom commands');
  assert.equal(trail(byId('AlignLeft')), 'Edit · Arrange');
  assert.equal(trail(byId('Undo')), 'Edit');
});

test('rows that can run come first, in table order; a typo still finds its row', () => {
  const ctx = { board: true, saved: true, selected: 0 };
  const { rows, fuzzy } = searchCommands('zoom', ctx, { handlerFor: () => ({ run() {} }) });
  assert.equal(fuzzy, false);
  const ids = rows.map((row) => row.command.id);
  assert.deepEqual(ids, ['ZoomIn', 'ZoomOut', 'ZoomToFit', 'ZoomActualSize', 'ZoomToSelection']);
  assert.equal(rows.at(-1).available, 'Select something first');

  const typo = searchCommands('prsntation', ctx, { handlerFor: () => ({ run() {} }) });
  assert.equal(typo.fuzzy, true);
  assert.equal(typo.rows[0].command.id, 'PresentationMode');
  assert.ok(fuzzyScore(byId('ZoomToFit'), 'zfit') > fuzzyScore(byId('ZoomToSelection'), 'zfit') || fuzzyScore(byId('ZoomToSelection'), 'zfit') === null);
  assert.equal(searchCommands('qqqqzzzz', ctx).rows.length, 0);
  assert.equal(searchCommands('', ctx).rows.length, COMMANDS.length, 'an empty query lists everything');
});

test('the arrows move over rows that can run, wrapping', () => {
  const rows = [{ available: true }, { available: 'no' }, { available: true }, { available: 'no' }];
  assert.equal(nextEnabled(rows, 0, 1), 2);
  assert.equal(nextEnabled(rows, 2, 1), 0, 'wraps');
  assert.equal(nextEnabled(rows, 0, -1), 2, 'wraps backwards');
  assert.equal(nextEnabled([{ available: 'no' }], 0, 1), -1);
  assert.equal(nextEnabled([], 0, 1), -1);
});

// ─────────────────────────────────────────────────────────── keys

const key = (fields) => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, key: '', code: '', ...fields });

test('a chord is ⌘ on a Mac and Ctrl elsewhere, never both', () => {
  assert.ok(chordMatches('Mod+K', key({ metaKey: true, key: 'k', code: 'KeyK' }), true));
  assert.ok(!chordMatches('Mod+K', key({ ctrlKey: true, key: 'k', code: 'KeyK' }), true));
  assert.ok(chordMatches('Mod+K', key({ ctrlKey: true, key: 'k', code: 'KeyK' }), false));
  assert.ok(!chordMatches('Mod+K', key({ metaKey: true, ctrlKey: true, key: 'k', code: 'KeyK' }), true), '⌃⌘K is not ⌘K');
  assert.ok(!chordMatches('Mod+K', key({ metaKey: true, shiftKey: true, key: 'K', code: 'KeyK' }), true));
});

test('keys are matched by position: ⌥M types µ, ⇧1 types !', () => {
  assert.ok(chordMatches('Mod+Alt+M', key({ metaKey: true, altKey: true, key: 'µ', code: 'KeyM' }), true));
  assert.ok(chordMatches('Mod+Shift+1', key({ metaKey: true, shiftKey: true, key: '!', code: 'Digit1' }), true));
  assert.ok(chordMatches('Mod+Shift+P', key({ ctrlKey: true, shiftKey: true, key: 'P', code: 'KeyP' }), false));
  assert.ok(chordMatches('Mod+,', key({ metaKey: true, key: ',', code: 'Comma' }), true));
  assert.ok(chordMatches('Mod+S', key({ metaKey: true, key: 's' }), true), 'no `code`: the key');
  assert.ok(!chordMatches('Mod+S', key({ metaKey: true, key: 's', code: 'KeyD' }), true), 'Dvorak S is where D is');
});

test('the palette prints only keys the browser binds', () => {
  assert.deepEqual(webKeys(byId('NewBoard'), null), [], '⌘N is the browser’s');
  assert.deepEqual(webKeys(byId('ZoomActualSize'), null), [], '⌘0 is the browser’s page zoom');
  assert.deepEqual(webKeys(byId('Redo'), null), ['Mod+Shift+Z', 'Mod+Y']);
  assert.deepEqual(webKeys(byId('Group'), { run() {}, keys: ['Mod+G'] }), ['Mod+G'], 'a registrant’s own keys');
  for (const [id, keys] of Object.entries(WEB_KEYS)) {
    assert.ok(byId(id), `${id} is a command`);
    assert.ok(keys.length > 0);
  }
});

test('the shortcut sheet is the desktop’s sections, generated from the table', () => {
  const sections = shortcutSections(label, { handlerFor: () => null });
  const headings = sections.map((section) => section.heading);
  assert.deepEqual(headings, ['Mouse and touch', 'Tools', 'Board', 'Edit', 'View', 'Preferences']);
  // Only the mouse section's right-hand side is a sentence (it wraps); every other is a chord.
  assert.deepEqual(sections.map((section) => section.prose === true), [true, false, false, false, false, false]);
  const tools = sections[1].rows;
  assert.deepEqual(tools[0], ['Select', 'V']);
  assert.ok(tools.some(([what, keys]) => what === 'Connector' && keys === 'C or L'));
  assert.ok(!tools.some(([what]) => what === 'Table'), 'a tool with no key earns no row');
  const edit = Object.fromEntries(sections.find((section) => section.heading === 'Edit').rows);
  assert.equal(edit.Redo, 'Mod+Shift+Z or Mod+Y');
  assert.equal(edit['Commands…'], 'Mod+K');
  const view = Object.fromEntries(sections.find((section) => section.heading === 'View').rows);
  assert.equal(view['Presentation mode'], 'Mod+Shift+P');
  assert.equal(view['Zoom to 100%'], undefined, 'no row for a key the browser keeps');
});

test('a key that is itself "+" is spelled, and two keys that spell the same are one', () => {
  // `chrome.js` `shortcutLabel` splits on "+"; a stand-in with its Mac spelling.
  const mac = (spec) => {
    const parts = String(spec).split('+').filter(Boolean);
    const key = parts.pop() || '';
    const has = (name) => parts.some((part) => part.toLowerCase() === name);
    const glyph = { Delete: '⌫', Backspace: '⌫' }[key] || (key.length === 1 ? key.toUpperCase() : key);
    return (has('alt') ? '⌥' : '') + (has('shift') ? '⇧' : '') + (has('mod') ? '⌘' : '') + glyph;
  };
  const spell = labelWith(mac);
  assert.equal(mac('+'), '', 'the bug this works around');
  assert.equal(spell('+'), '+');
  assert.equal(spell('Mod++'), '⌘+');
  assert.equal(spell('Mod+Shift+P'), '⇧⌘P');
  const edit = shortcutSections(spell, { handlerFor: () => null }).find((section) => section.heading === 'Edit');
  assert.equal(Object.fromEntries(edit.rows).Delete, '⌫', 'Delete and Backspace are both ⌫ on a Mac');
  const view = shortcutSections(spell, { handlerFor: () => null }).find((section) => section.heading === 'View');
  assert.equal(Object.fromEntries(view.rows)['Zoom in'], '+');
});

test('About says the version, the build and the server', () => {
  const lines = aboutText({ version: '1.1.0', build: 'abc123', server: '127.0.0.1:5000' });
  assert.equal(lines[0], 'Velm 1.1.0 · build abc123');
  assert.ok(lines.includes('No account, no cloud, no telemetry.'));
  assert.match(lines.at(-1), /127\.0\.0\.1:5000/);
});

// ─────────────────────────────────────────────────────────── settings

function fakeServer(initial = {}) {
  const state = { body: { ...initial }, revision: 'r1', posts: [], conflictOnce: false };
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'POST') {
      state.posts.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (state.conflictOnce) {
        state.conflictOnce = false;
        state.revision = 'r2';
        return { ok: false, status: 409, json: async () => ({}) };
      }
      const match = init.headers['if-match'];
      if (match && match !== `"${state.revision}"`) return { ok: false, status: 409, json: async () => ({}) };
      Object.assign(state.body, JSON.parse(init.body));
      state.revision = `r${Number(state.revision.slice(1)) + 1}`;
    }
    return { ok: true, status: 200, json: async () => ({ ...state.body, revision: state.revision }) };
  };
  return { state, fetch };
}

const win = (fetch) => ({ fetch, location: { href: 'http://127.0.0.1:4000/index.html' }, setTimeout, clearTimeout });

test('the desktop’s defaults, and only booleans for the four keys', () => {
  assert.deepEqual(readValues(null), { align_objects: true, snap_to_grid: false, link_previews: true, minimap: false });
  assert.deepEqual(readValues({ link_previews: false, minimap: 'yes' }), { ...DEFAULTS, link_previews: false });
  assert.ok(isSettingChange('link_previews', false));
  assert.ok(!isSettingChange('theme', 'dark'));
  assert.ok(!isSettingChange('minimap', 'on'));
  const schema = settingsSchema({ platform: 'MacIntel' });
  assert.deepEqual(schema.map((row) => row.key), ['align_objects', 'snap_to_grid', 'link_previews']);
  assert.match(schema[0].description, /hold ⌘ to suspend/);
  assert.match(settingsSchema({ platform: 'Win32' })[0].description, /hold Ctrl to suspend/);
  const message = settingsMessage({ link_previews: false }, 'abc', { platform: 'Linux' });
  assert.equal(message.values.link_previews, false);
  assert.equal(message.revision, 'abc');
  assert.equal(message.schema.length, 3);
});

test('the store reads, writes with If-Match, and retries once on a stale revision', async () => {
  const server = fakeServer({ link_previews: true });
  const store = createSettings({ apiBase: 'http://127.0.0.1:4000', win: win(server.fetch) });
  const seen = [];
  store.watch((values, source) => seen.push([source, values.link_previews]));
  await store.load();
  assert.equal(store.revision, 'r1');
  await store.set('link_previews', false);
  assert.equal(server.state.posts[0].url, 'http://127.0.0.1:4000/api/v1/preferences');
  assert.equal(server.state.posts[0].headers['if-match'], '"r1"');
  assert.deepEqual(server.state.posts[0].body, { link_previews: false });
  assert.equal(store.values.link_previews, false);
  server.state.conflictOnce = true;
  await store.set('snap_to_grid', true);
  assert.equal(server.state.posts.length, 3, 'a 409, a read, the same change again');
  assert.equal(store.values.snap_to_grid, true);
  assert.deepEqual(seen.map(([source]) => source), ['load', 'set', 'set']);
  await assert.rejects(store.set('theme', true), /not a setting/);
  assert.equal(store.adopt({ minimap: true }, 'r9'), true);
  assert.equal(store.revision, 'r9');
  assert.equal(store.adopt({ minimap: true }), false, 'nothing changed, nothing said');
});

test('a token goes in a header, never the address', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const store = createSettings({ apiBase: '', blobBase: '/api/v1/blobs/', token: 'secret', win: win(fetch) });
  await store.load();
  assert.ok(!calls[0].url.includes('secret'));
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret');
});

// ─────────────────────────────────────────────────────────── the start view

test('a camera from the report, from the server, and when the address wins', () => {
  assert.deepEqual(cameraFromReport('2.000000 10.500 -3.000 1.000000 2.0000'), [10.5, -3, 2]);
  assert.equal(cameraFromReport('none'), null);
  assert.equal(cameraFromReport('busy'), null);
  assert.equal(cameraFromReport('0 1 2'), null, 'a zero zoom is no camera');
  assert.deepEqual(readCamera({ camera: [1, 2, 0.5] }), [1, 2, 0.5]);
  assert.equal(readCamera({ camera: null }), null);
  assert.equal(readCamera({ camera: [1, 2] }), null);
  assert.equal(readCamera({ camera: [1, 2, -1] }), null);
  assert.ok(addressChoosesCamera('?board=a&item=1@2'));
  assert.ok(addressChoosesCamera('?board=a&zoom=2'));
  assert.ok(!addressChoosesCamera('?board=a&embed=1&tab=1'));
});

test('set here stores the device zoom; go puts the camera back, or fits with none', async () => {
  let stored = null;
  const posts = [];
  const fetch = async (url, init = {}) => {
    if (init.method === 'POST') {
      posts.push({ url, body: JSON.parse(init.body) });
      stored = JSON.parse(init.body).camera;
    }
    return { ok: true, status: 200, json: async () => ({ camera: stored }) };
  };
  const calls = [];
  const mod = {
    velm_camera_now: () => '1.500000 100.000 200.000 0.750000 2.0000',
    velm_camera_set: (x, y, z) => {
      calls.push(['set', x, y, z]);
      return calls.filter(([what]) => what === 'set').length === 1 ? 'busy' : 'ok';
    },
    fit_board: () => calls.push(['fit']),
  };
  const view = createStartView({ boardId: 'My Board', apiBase: 'http://127.0.0.1:4000', win: win(fetch) });
  assert.equal(await view.go(mod), 'fit', 'no start view: the board fitted, as the desktop does');
  assert.equal(await view.here(mod), 'Start view set');
  assert.equal(posts[0].url, 'http://127.0.0.1:4000/api/v1/boards/My%20Board/start-view');
  assert.deepEqual(posts[0].body, { camera: [100, 200, 1.5] });
  assert.equal(await view.go(mod), 'start');
  assert.deepEqual(calls.filter(([what]) => what === 'set').at(-1), ['set', 100, 200, 1.5], 'asked again after busy');
  const none = createStartView({ boardId: null, apiBase: 'http://127.0.0.1:4000', win: win(fetch) });
  assert.equal(none.available, false);
  await assert.rejects(none.here(mod), /Save the board first/);
});

// ─────────────────────────────────────────────────────────── presentation

test('the deck reads, and stepping stops at either end', () => {
  assert.deepEqual(readDeck('[{"scene":4,"item":"1@2","title":"Intro","rect":[0,0,1,1]}]'), [{ scene: 4, item: '1@2', title: 'Intro' }]);
  assert.equal(readDeck('busy'), null);
  assert.equal(readDeck('none'), null);
  assert.deepEqual(readDeck('[]'), []);
  assert.equal(stepSlide(0, -1, 5), 0);
  assert.equal(stepSlide(4, 1, 5), 4);
  assert.equal(stepSlide(2, 1, 5), 3);
  assert.equal(stepSlide(9, 0, 5), 4, 'a deck that shrank');
  assert.equal(stepSlide(0, 1, 0), 0);
  assert.match(NO_FRAMES, /frame tool \(F\)/);
});

test('the presenting keys are the desktop’s, and chords are left alone', () => {
  for (const name of ['ArrowRight', 'ArrowDown', 'PageDown', ' ']) assert.equal(keyAction(key({ key: name })), 1, name);
  for (const name of ['ArrowLeft', 'ArrowUp', 'PageUp']) assert.equal(keyAction(key({ key: name })), -1, name);
  assert.equal(keyAction(key({ key: ' ', shiftKey: true })), -1);
  assert.equal(keyAction(key({ key: 'Home' })), -Infinity);
  assert.equal(keyAction(key({ key: 'End' })), Infinity);
  assert.equal(keyAction(key({ key: 'Escape' })), 'leave');
  assert.equal(keyAction(key({ key: 'ArrowRight', metaKey: true })), null);
  assert.equal(keyAction(key({ key: 'a' })), null);
});

// ─────────────────────────────────────────────────────────── minimap and context

test('the map has room only in a window that can spare it, and reads its view', () => {
  assert.ok(roomForMap(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT));
  assert.ok(!roomForMap(MIN_WINDOW_WIDTH - 1, 900));
  assert.ok(!roomForMap(1200, MIN_WINDOW_HEIGHT - 1));
  assert.deepEqual(readMapView('{"content":[0,0,10,10],"view":[1,2,3,4]}').view, [1, 2, 3, 4]);
  assert.equal(readMapView('none'), null);
  assert.equal(readMapView('busy'), null);
  assert.equal(readMapView('{"view":[1,2]}'), null);
});

test('the board’s context is read off the module, as the desktop’s CommandContext', () => {
  const mod = {
    camera_report: () => '1 0 0 1',
    selection_summary: () => JSON.stringify({ count: 3, locked_count: 3, kinds: ['sticky', 'group'] }),
    velm_history_state: () => '1 0',
    velm_clip_report: () => '2 0 0 0',
    push_state: () => 'unsaved',
  };
  assert.deepEqual(boardContext(mod, { boardId: 'b' }), {
    board: true, saved: true, dirty: true, undo: true, redo: false, clipboard: true,
    selected: 3, anyLocked: true, allLocked: true, anyGroup: true, opaque: false,
  });
  const before = boardContext({ camera_report: () => 'none' }, {});
  assert.equal(before.board, false);
  assert.equal(before.saved, false);
  assert.equal(before.selected, 0);
  const throwing = boardContext({ camera_report: () => { throw new Error('poisoned'); } }, {});
  assert.equal(throwing.board, false, 'a module that throws reads as no board');
});
