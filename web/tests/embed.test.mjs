// `web/embed.js` under `node --test`: the handshake, the credential and the theme, with no
// browser. Run: `node --test web/tests/` (see docs/embed/VA.md).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_FILE_NAME,
  MAX_FIND_CHARS,
  PROTOCOL,
  applyTheme,
  cleanFileName,
  cleanMimeType,
  connectToHost,
  envelope,
  installAuthorizedFetch,
  installBoardHandoff,
  installLinkHandoff,
  isOpenableLink,
  normalizeApiBase,
  parseClock,
  parseLocale,
  localeFor,
  MAX_LOCALE_CHARS,
  parseHexColor,
  parseTheme,
  readBoardRequest,
  readInit,
  readMessage,
  readOptions,
  routeRequest,
  sanitizeColors,
  sanitizeFont,
} from '../embed.js';
import { openBoardElsewhere } from '../search.js';

const PAGE = 'http://app.local/velm/boards.html?embed=1';

test('the page options come from the query, the token never does', () => {
  const options = readOptions('?embed=1&tab=1&board=plan&api=http%3A%2F%2F127.0.0.1%3A5000%2F&token=secret');
  assert.equal(options.embed, true);
  assert.equal(options.tab, true);
  assert.equal(options.board, 'plan');
  assert.equal(options.api, 'http://127.0.0.1:5000/');
  assert.equal('token' in options, false, 'readOptions must not surface a token from the URL');
  assert.deepEqual(readOptions(''), { embed: false, tab: false, api: null, board: null, theme: null });
  assert.equal(readOptions('?embed=true').embed, false, 'only embed=1 turns the handshake on');
});

test('a theme is one of two words', () => {
  assert.equal(parseTheme('dark'), 'dark');
  assert.equal(parseTheme(' LIGHT '), 'light');
  assert.equal(parseTheme('blue'), null);
  assert.equal(parseTheme(undefined), null);
});

test('the API base is an absolute http(s) URL ending in a slash, with no credentials', () => {
  assert.equal(normalizeApiBase('http://127.0.0.1:5000', PAGE), 'http://127.0.0.1:5000/');
  assert.equal(normalizeApiBase('http://127.0.0.1:5000/x?y=1#z', PAGE), 'http://127.0.0.1:5000/x/');
  assert.equal(normalizeApiBase('', PAGE), 'http://app.local/');
  assert.equal(normalizeApiBase(null, PAGE), 'http://app.local/');
  assert.equal(normalizeApiBase('javascript:alert(1)', PAGE), null);
  assert.equal(normalizeApiBase('file:///etc/passwd', PAGE), null);
  assert.equal(normalizeApiBase('http://user:pw@127.0.0.1:5000/', PAGE), null);
});

test('host colours: hex only, known names only; fonts: no CSS syntax', () => {
  assert.equal(parseHexColor('#1A1A1A'), '#1a1a1a');
  assert.equal(parseHexColor('#fff'), '#fff');
  assert.equal(parseHexColor('red'), null);
  assert.equal(parseHexColor('#12345'), null);
  assert.deepEqual(sanitizeColors({ canvas: '#000', accent: 'url(x)', bogus: '#fff' }), { canvas: '#000' });
  assert.equal(sanitizeFont('Inter, system-ui, sans-serif'), 'Inter, system-ui, sans-serif');
  assert.equal(sanitizeFont('x; background: red'), null);
  assert.equal(sanitizeFont('url(http://evil)'), null);
  assert.equal(sanitizeFont('a{b}'), null);
  assert.equal(sanitizeFont('x'.repeat(301)), null);
});

test('every message wears the envelope, and the envelope wins over the fields', () => {
  assert.deepEqual(envelope('velm:ready', { page: 'library' }), { page: 'library', type: 'velm:ready', protocol: PROTOCOL });
  assert.deepEqual(envelope('velm:ready', { type: 'evil', protocol: 9 }), { type: 'velm:ready', protocol: PROTOCOL });
});

test('a message is read only from the expected window, on this origin, in the protocol', () => {
  const parent = {};
  const good = { source: parent, origin: 'http://app.local', data: { type: 'velm:init', protocol: 1 } };
  assert.deepEqual(readMessage(good, parent, 'http://app.local'), good.data);
  assert.equal(readMessage({ ...good, source: {} }, parent, 'http://app.local'), null, 'another window');
  assert.equal(readMessage({ ...good, origin: 'http://evil' }, parent, 'http://app.local'), null, 'another origin');
  assert.equal(readMessage({ ...good, origin: 'null' }, parent, 'null'), null, 'an opaque origin proves nothing');
  assert.equal(readMessage({ ...good, data: { type: 'velm:init', protocol: 2 } }, parent, 'http://app.local'), null);
  assert.equal(readMessage({ ...good, data: { type: 'other', protocol: 1 } }, parent, 'http://app.local'), null);
  assert.equal(readMessage({ ...good, data: 'velm:init' }, parent, 'http://app.local'), null);
  assert.equal(readMessage({ ...good, data: [1] }, parent, 'http://app.local'), null);
});

test('velm:init is validated: base, printable token, look, title, link mode, file saving and settings', () => {
  const init = readInit({ apiBase: 'http://127.0.0.1:5000', token: 'a'.repeat(64), theme: 'dark', colors: { accent: '#007cf7' }, font: 'Inter', title: '  Plan  ' }, PAGE);
  assert.deepEqual(init, {
    apiBase: 'http://127.0.0.1:5000/',
    token: 'a'.repeat(64),
    theme: 'dark',
    colors: { accent: '#007cf7' },
    font: 'Inter',
    clock: null,
    title: 'Plan',
    links: 'host',
    files: 'page',
    settings: 'page',
    locale: null,
  });
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', locale: 'ja-JP' }, PAGE).locale, 'ja-JP');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', locale: 'ja JP' }, PAGE).locale, null, 'not a tag: the browser decides');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', settings: 'host' }, PAGE).settings, 'host');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', settings: 'HOST' }, PAGE).settings, 'page', 'only "host" hands settings up');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', clock: '24' }, PAGE).clock, '24');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', clock: '12' }, PAGE).clock, '12');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', clock: 'h23' }, PAGE).clock, null, 'only the two words');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', links: 'window' }, PAGE).links, 'window');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', files: 'host' }, PAGE).files, 'host');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', files: 'yes' }, PAGE).files, 'page', 'only "host" hands files up');
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', token: 'has space' }, PAGE), null);
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', token: 'x'.repeat(513) }, PAGE), null);
  assert.equal(readInit({ apiBase: 'ftp://127.0.0.1' }, PAGE), null);
  assert.equal(readInit({ apiBase: 'http://127.0.0.1:5000', token: '' }, PAGE).token, null);
});

test('the token goes to the API base and nowhere else; a restarted server is followed', () => {
  const connection = { bootBase: 'http://127.0.0.1:5000/', base: 'http://127.0.0.1:5000/', token: 't' };
  assert.deepEqual(routeRequest('http://127.0.0.1:5000/api/v1/library', connection, PAGE), {
    url: 'http://127.0.0.1:5000/api/v1/library',
    authorize: true,
  });
  assert.equal(routeRequest('http://127.0.0.1:5001/api/v1/library', connection, PAGE), null);
  assert.equal(routeRequest('https://example.com/', connection, PAGE), null);
  assert.equal(routeRequest('./vellum_web_bg.wasm', connection, PAGE), null, 'the page itself is left alone');
  // velmd restarted on another port: the board still holds addresses under the old base.
  connection.base = 'http://127.0.0.1:6000/';
  assert.deepEqual(routeRequest('http://127.0.0.1:5000/api/v1/boards/a/sync', connection, PAGE), {
    url: 'http://127.0.0.1:6000/api/v1/boards/a/sync',
    authorize: true,
  });
  assert.equal(routeRequest('http://127.0.0.1:5000/x', { ...connection, token: null }, PAGE).authorize, false);
});

test('installAuthorizedFetch adds the header only for the API, and is idempotent', async () => {
  const calls = [];
  const win = {
    location: { href: PAGE },
    Headers,
    Request,
    fetch: async (input, init) => {
      calls.push({ input, init });
      return new Response('ok');
    },
  };
  const connection = { bootBase: 'http://127.0.0.1:5000/', base: 'http://127.0.0.1:5000/', token: 'tok' };
  installAuthorizedFetch(win, connection);
  const wrapped = win.fetch;
  installAuthorizedFetch(win, connection);
  assert.equal(win.fetch, wrapped, 'a second install wraps nothing twice');

  await win.fetch('http://127.0.0.1:5000/api/v1/library', { headers: { accept: 'application/json' } });
  assert.equal(calls[0].init.headers.get('authorization'), 'Bearer tok');
  assert.equal(calls[0].init.headers.get('accept'), 'application/json');

  await win.fetch('https://example.com/picture.png');
  assert.equal(calls[1].input, 'https://example.com/picture.png');
  assert.equal(calls[1].init, undefined, 'any other origin is untouched');

  await win.fetch(new Request('http://127.0.0.1:5000/api/v1/boards'));
  assert.equal(calls[2].input.headers.get('authorization'), 'Bearer tok');

  connection.token = 'new';
  connection.base = 'http://127.0.0.1:6000/';
  await win.fetch('http://127.0.0.1:5000/api/v1/boards/a/sync', { method: 'POST' });
  assert.equal(calls[3].input, 'http://127.0.0.1:6000/api/v1/boards/a/sync');
  assert.equal(calls[3].init.headers.get('authorization'), 'Bearer new');
  assert.equal(calls[3].init.method, 'POST');
});

test('window.open becomes a hand-off to the host, for web links only', () => {
  const posted = [];
  const win = {};
  installLinkHandoff(win, (type, fields) => posted.push({ type, ...fields }));
  assert.equal(win.open('https://example.com/a b'), null);
  assert.equal(win.open('javascript:alert(1)'), null);
  assert.equal(win.open('file:///etc/passwd'), null);
  assert.deepEqual(posted, [{ type: 'velm:open-link', url: 'https://example.com/a%20b' }]);
  assert.equal(isOpenableLink('http://x.test'), true);
  assert.equal(isOpenableLink('data:text/html,hi'), false);
});

function fakeDocument() {
  const attributes = new Map();
  const properties = new Map();
  return {
    attributes,
    properties,
    documentElement: {
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, String(value)),
      removeAttribute: (name) => attributes.delete(name),
      style: {
        colorScheme: '',
        setProperty: (name, value) => properties.set(name, value),
        removeProperty: (name) => properties.delete(name),
      },
    },
  };
}

test('applyTheme sets the attribute, the scheme, the host colours, and replaces them next time', () => {
  const doc = fakeDocument();
  const win = new EventTarget();
  win.CustomEvent = CustomEvent;
  const events = [];
  win.addEventListener('velm:themechange', (event) => events.push(event.detail));

  assert.equal(applyTheme(doc, win, { theme: 'dark', colors: { canvas: '#1a1a1a', surface: '#242424', danger: '#ff0000' }, font: 'Inter' }), 'dark');
  assert.equal(doc.attributes.get('data-velm-theme'), 'dark');
  assert.equal(doc.documentElement.style.colorScheme, 'dark');
  assert.equal(doc.properties.get('--velm-bg'), '#1a1a1a');
  assert.equal(doc.properties.get('--velm-surface'), '#242424');
  assert.equal(doc.properties.get('--velm-float'), '#242424', 'surface is also the floating surface');
  assert.equal(doc.properties.get('--velm-font-sans'), 'Inter');

  applyTheme(doc, win, { theme: 'light', colors: { canvas: '#ffffff' } });
  assert.equal(doc.properties.get('--velm-bg'), '#ffffff');
  assert.equal(doc.properties.has('--velm-danger'), false, 'a colour the host stopped sending is removed');
  assert.equal(doc.properties.has('--velm-font-sans'), false);
  assert.deepEqual(events, [{ theme: 'dark', changed: true, clock: null }, { theme: 'light', changed: true, clock: null }]);

  assert.equal(applyTheme(doc, win, { theme: 'purple' }), 'light', 'anything else is light');
});

function fakeFrameWindow({ origin = 'http://app.local' } = {}) {
  const listeners = [];
  const posted = [];
  const parent = { postMessage: (message, target) => posted.push({ message, target }) };
  return {
    posted,
    parent,
    win: {
      location: { origin, href: `${origin}/velm/boards.html?embed=1` },
      parent,
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      addEventListener: (type, fn) => {
        if (type === 'message') listeners.push(fn);
      },
    },
    deliver(event) {
      for (const fn of listeners) fn(event);
    },
  };
}

test('connectToHost says hello, takes the first valid init, and hands later ones on', async () => {
  const frame = fakeFrameWindow();
  const host = connectToHost({ win: frame.win, page: 'library', board: 'plan', timeoutMs: 2000 });
  assert.deepEqual(frame.posted[0], {
    message: { page: 'library', board: 'plan', type: 'velm:hello', protocol: 1 },
    target: 'http://app.local',
  });

  // Ignored: a stranger, and an init with no usable base.
  frame.deliver({ source: {}, origin: 'http://app.local', data: envelope('velm:init', { apiBase: 'http://127.0.0.1:1/', token: 'x' }) });
  frame.deliver({ source: frame.parent, origin: 'http://app.local', data: envelope('velm:init', { apiBase: 'ftp://x' }) });
  assert.equal(frame.posted.at(-1).message.type, 'velm:error');

  const seen = [];
  host.on('velm:init', (data) => seen.push(data.token));
  frame.deliver({
    source: frame.parent,
    origin: 'http://app.local',
    data: envelope('velm:init', { apiBase: 'http://127.0.0.1:5000/', token: 'one', theme: 'dark' }),
  });
  const { connection, init } = await host.ready;
  assert.equal(connection.base, 'http://127.0.0.1:5000/');
  assert.equal(connection.token, 'one');
  assert.equal(init.theme, 'dark');

  // velmd restarted: the same connection object moves.
  frame.deliver({
    source: frame.parent,
    origin: 'http://app.local',
    data: envelope('velm:init', { apiBase: 'http://127.0.0.1:6000/', token: 'two' }),
  });
  assert.equal(connection.bootBase, 'http://127.0.0.1:5000/');
  assert.equal(connection.base, 'http://127.0.0.1:6000/');
  assert.equal(connection.token, 'two');
  assert.deepEqual(seen, ['one', 'two']);
});

test('connectToHost gives up with init-timeout, and refuses an opaque origin', async () => {
  const frame = fakeFrameWindow();
  await assert.rejects(connectToHost({ win: frame.win, page: 'board', timeoutMs: 30 }).ready, { code: 'init-timeout' });
  const opaque = fakeFrameWindow({ origin: 'null' });
  await assert.rejects(connectToHost({ win: opaque.win, page: 'board', timeoutMs: 30 }).ready, { code: 'internal' });
});

test('a file name handed to a host is a name, never a path, and never empty', () => {
  assert.equal(cleanFileName('Plan.svg'), 'Plan.svg');
  assert.equal(cleanFileName('../../etc/passwd'), 'etc passwd', 'no folder, and not a dot file');
  assert.equal(cleanFileName('a\u0000b:c*?.csv'), 'a b c .csv');
  assert.equal(cleanFileName('.hidden'), 'hidden');
  assert.equal(cleanFileName(' . . '), 'Velm export');
  assert.equal(cleanFileName(undefined), 'Velm export');
  assert.equal(cleanFileName('trailing. '), 'trailing', 'Windows drops a trailing dot or space');
  assert.equal(cleanFileName('CON'), 'Velm CON', 'a Windows device name is not a file');
  assert.equal(cleanFileName('nul.txt'), 'Velm nul.txt');
  assert.equal(cleanFileName('console.svg'), 'console.svg');
  const long = cleanFileName(`${'x'.repeat(300)}.svg`);
  assert.equal(long.length, MAX_FILE_NAME);
  assert.ok(long.endsWith('.svg'), 'a long name keeps its extension');
});

test('a MIME type is passed on bare, or as a byte stream', () => {
  assert.equal(cleanMimeType('image/svg+xml'), 'image/svg+xml');
  assert.equal(cleanMimeType('text/csv; charset=utf-8'), 'text/csv');
  assert.equal(cleanMimeType('IMAGE/PNG'), 'image/png');
  assert.equal(cleanMimeType('evil'), 'application/octet-stream');
  assert.equal(cleanMimeType('a/b<script>'), 'application/octet-stream');
  assert.equal(cleanMimeType(null), 'application/octet-stream');
});

test('the host\'s clock is "12" or "24"; anything else follows the language', () => {
  assert.equal(parseClock('12'), '12');
  assert.equal(parseClock('24'), '24');
  assert.equal(parseClock(12), '12', 'the number reads the same');
  assert.equal(parseClock(24), '24');
  for (const other of ['', ' 24', 'h23', 'h12', '13', 0, null, undefined, {}, ['24'], true]) {
    assert.equal(parseClock(other), null, `${JSON.stringify(other)} is no clock`);
  }
});

test('the host\'s locale is a tag — BCP 47 or POSIX — or null, which follows the browser', () => {
  for (const tag of ['ja', 'ja-JP', 'ko-KR', 'zh-Hant-TW', 'en-US-u-hc-h23', 'ja_JP.UTF-8', 'sr_RS@latin', 'fil-PH']) {
    assert.equal(parseLocale(tag), tag, `${tag} is a locale`);
  }
  assert.equal(parseLocale('  ja-JP  '), 'ja-JP', 'trimmed');
  // `ja` and parts of 16 letters, cut at the limit: `ja-abcdefghijklmnop-…-abcdefghij`.
  const longest = ['ja', ...Array(4).fill('abcdefghijklmnop')].join('-').slice(0, MAX_LOCALE_CHARS);
  assert.equal(longest.length, MAX_LOCALE_CHARS);
  assert.equal(parseLocale(longest), longest, 'at the limit');
  assert.equal(parseLocale(`${longest}x`), null, 'one past it');
  for (const other of ['', '   ', 'j', 'C', '1a', 'ja JP', 'ja--JP', 'ja-', '-ja', 'ja-JP;q=0.9', 'ja,ko', 'ja-<b>', 'ja-' + 'a'.repeat(17), 12, null, undefined, {}, ['ja'], true]) {
    assert.equal(parseLocale(other), null, `${JSON.stringify(other)} is no locale`);
  }
});

test('a board reads Han by the host\'s locale, else the browser\'s, else nothing', () => {
  const browser = (language) => ({ navigator: { language } });
  assert.equal(localeFor('ja-JP', browser('en-US')), 'ja-JP', 'the host wins');
  assert.equal(localeFor(null, browser('ko-KR')), 'ko-KR', 'no host locale: the browser');
  assert.equal(localeFor('not a tag', browser('ko-KR')), 'ko-KR', 'a bad host locale: the browser');
  assert.equal(localeFor(null, browser('')), '', 'neither');
  assert.equal(localeFor(null, browser('junk tag')), '', 'a browser language that is no tag');
  assert.equal(localeFor(null, { navigator: {} }), '');
  assert.equal(localeFor(null, {}), '');
  assert.equal(localeFor(null, null), '');
});

test('applyTheme puts the clock on <html> with the look, and a look without one takes it off', () => {
  const doc = fakeDocument();
  const win = new EventTarget();
  win.CustomEvent = CustomEvent;
  const events = [];
  win.addEventListener('velm:themechange', (event) => events.push(event.detail));

  applyTheme(doc, win, { theme: 'dark', clock: '24' });
  assert.equal(doc.attributes.get('data-velm-clock'), '24');
  applyTheme(doc, win, { theme: 'dark', clock: 12 });
  assert.equal(doc.attributes.get('data-velm-clock'), '12');
  applyTheme(doc, win, { theme: 'dark', clock: 'h23' });
  assert.equal(doc.attributes.has('data-velm-clock'), false, 'a clock that is not one is no clock');
  applyTheme(doc, win, { theme: 'light', clock: '24' });
  applyTheme(doc, win, { theme: 'light' });
  assert.equal(doc.attributes.has('data-velm-clock'), false, 'a look with no clock: the language decides again');
  assert.deepEqual(events.map((detail) => detail.clock), ['24', '12', null, '24', null]);
});

test('a request to open a board: an id is required, the rest is dropped when malformed', () => {
  assert.deepEqual(readBoardRequest({ id: 'b-1', title: '  Plan  ', item: '42@7', find: '  red car ' }), {
    id: 'b-1',
    title: 'Plan',
    item: '42@7',
    find: 'red car',
  });
  assert.deepEqual(readBoardRequest({ id: 'b-1' }), { id: 'b-1', title: null, item: null, find: null });
  for (const bad of [null, undefined, 'b-1', 42, {}, { id: '' }, { id: 7 }, { id: 'x'.repeat(257) }]) {
    assert.equal(readBoardRequest(bad), null, `${JSON.stringify(bad)} opens nothing`);
  }
  assert.equal(readBoardRequest({ id: 'x'.repeat(256) }).id.length, 256);
  // A malformed item or find never stops the board itself from opening.
  for (const item of ['42', '@7', '42@', 'a@7', '42@7 ', ' 42@7', '42@7@1', '1'.repeat(21) + '@7', 42, 'javascript:alert(1)']) {
    const request = readBoardRequest({ id: 'b-1', item });
    assert.equal(request.item, null, `${JSON.stringify(item)} is no item`);
    assert.equal(request.id, 'b-1');
  }
  assert.equal(readBoardRequest({ id: 'b-1', item: '18446744073709551615@4294967295' }).item, '18446744073709551615@4294967295');
  assert.equal(readBoardRequest({ id: 'b-1', find: '   ' }).find, null);
  assert.equal(readBoardRequest({ id: 'b-1', title: 7 }).title, null);
  // Clipped by characters, never through a surrogate pair.
  const long = `${'a'.repeat(MAX_FIND_CHARS - 1)}😀😀`;
  const clipped = readBoardRequest({ id: 'b-1', find: long }).find;
  assert.equal(Array.from(clipped).length, MAX_FIND_CHARS);
  assert.equal(clipped.endsWith('😀'), true);
  assert.equal(Array.from(readBoardRequest({ id: 'b-1', title: 'é'.repeat(900) }).title).length, 500);
});

/** A window to raise `velm:open-board` on: framed (a tab) unless `top` is itself. */
function fakeBoardWindow({ framed = true } = {}) {
  const win = new EventTarget();
  win.CustomEvent = CustomEvent;
  win.self = win;
  win.top = framed ? {} : win;
  const assigned = [];
  win.location = { href: 'http://app.local/velm/index.html?board=a', assign: (url) => assigned.push(url) };
  return { win, assigned };
}

test('in a tab, a board-open request is taken and handed to the shell', () => {
  const { win } = fakeBoardWindow();
  const posted = [];
  installBoardHandoff(win, (type, fields) => posted.push({ type, ...fields }));

  // `search.js` raises it (find.js's All boards, import.js's new board); the shell gets it.
  assert.equal(openBoardElsewhere(win, { id: 'b-2', title: 'Roadmap', item: '42@7', find: 'red car' }), 'host');
  assert.equal(openBoardElsewhere(win, { id: 'b-3', title: 'Imported', item: undefined, find: undefined }), 'host');
  assert.deepEqual(posted, [
    { type: 'velm:open-board', id: 'b-2', title: 'Roadmap', item: '42@7', find: 'red car' },
    { type: 'velm:open-board', id: 'b-3', title: 'Imported' },
  ]);

  // A request with no board is not taken: the raiser says it could not, as with nobody there.
  posted.length = 0;
  assert.equal(openBoardElsewhere(win, { id: '', title: 'Nothing' }), 'unanswered');
  // A malformed item is dropped and the board still opens.
  assert.equal(openBoardElsewhere(win, { id: 'b-2', item: '<img>', find: 'x' }), 'host');
  assert.deepEqual(posted, [{ type: 'velm:open-board', id: 'b-2', find: 'x' }]);
});

test('the board-open hand-off: once per window, removable, and never over someone else\'s', () => {
  const { win } = fakeBoardWindow();
  const posted = [];
  const post = (type, fields) => posted.push({ type, ...fields });
  installBoardHandoff(win, post);
  const remove = installBoardHandoff(win, post);
  assert.equal(openBoardElsewhere(win, { id: 'b-2' }), 'host');
  assert.equal(posted.length, 1, 'installed twice, handed on once');
  remove();
  assert.equal(openBoardElsewhere(win, { id: 'b-2' }), 'unanswered', 'removed: a tab with nobody to ask');
  assert.equal(posted.length, 1);

  // Somebody earlier took it: not handed on a second time.
  const taken = fakeBoardWindow();
  taken.win.addEventListener('velm:open-board', (event) => event.preventDefault());
  installBoardHandoff(taken.win, post);
  assert.equal(openBoardElsewhere(taken.win, { id: 'b-2' }), 'host');
  assert.equal(posted.length, 1);

  // Off frames nobody hands it on, and the page goes to the board itself.
  const alone = fakeBoardWindow({ framed: false });
  assert.equal(openBoardElsewhere(alone.win, { id: 'b-2', item: '42@7', find: 'red' }), 'navigated');
  const went = new URL(alone.assigned[0]);
  assert.equal(went.searchParams.get('board'), 'b-2');
  assert.equal(went.searchParams.get('item'), '42@7');
  assert.equal(went.searchParams.get('find'), 'red');
});
