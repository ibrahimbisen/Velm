#!/usr/bin/env node
// The board page's export, import, history and find in a real browser, against a real velmd —
// the parts `node --test` can only check in pieces, because their other half is wasm
// (`crates/vellum-web/src/download/*.rs`), a crate in which no test can run.
//
//   node web/tests/io.e2e.mjs --velmd <path to velmd> [--chrome <path>] [--dist web/dist]
//                             [--headed] [--keep]
//
// Needs a built bundle (`scripts/build-web.sh`), a built velmd (`cargo build -p velmd`) and a
// Chrome with WebGPU. Only Node's own modules: Chrome is driven over the DevTools protocol.
//
// ⚠ It never touches a real Velm folder. velmd's data folder, its HOME and the Chrome profile
// are made under the system's temporary directory and removed at the end (`--keep` keeps them,
// with the screenshots, and prints where).
//
// What it runs, on boards it makes through velmd's own Miro import:
// - **export** — PNG at 1× and 2× on white, transparent and the board's colour; PDF with a page
//   per frame and fonts when asked; SVG with its pictures inside and a font fallback; CSV; the
//   Velm backup; a selection exported on its own; the Board menu's *Export…*.
// - **import** — ⌘V of a Miro board into the open board; the Board menu's *Import from Miro…*
//   with a `.rtb` backup attached, which makes a new board with its pictures and opens it.
// - **history** — keep a version, delete everything, preview the version, restore it as one
//   undo step that keeps a version of the board before it; the dialog's list, preview and the
//   reader's 12- or 24-hour clock.
// - **find** — a board opened on a search hit; *All boards* finding words on another board and
//   opening it there.
// - The Board menu's rows grouped as the desktop's Board menu groups them.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WEB = path.join(REPO, 'web');

// ── arguments ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { velmd: null, chrome: null, dist: path.join(WEB, 'dist'), headed: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--velmd') out.velmd = argv[++i];
    else if (arg === '--chrome') out.chrome = argv[++i];
    else if (arg === '--dist') out.dist = path.resolve(argv[++i]);
    else if (arg === '--headed') out.headed = true;
    else if (arg === '--keep') out.keep = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!out.velmd) {
    const target = process.env.CARGO_TARGET_DIR || path.join(REPO, 'target');
    out.velmd = path.join(target, 'debug', process.platform === 'win32' ? 'velmd.exe' : 'velmd');
  }
  if (!out.chrome) {
    out.chrome = process.env.CHROME || {
      darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    }[process.platform] || 'google-chrome';
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
for (const [what, file] of [['velmd', args.velmd], ['Chrome', args.chrome], ['the bundle', path.join(args.dist, 'index.html')]]) {
  if (!fs.existsSync(file)) {
    console.error(`io.e2e: ${what} is not at ${file}.`);
    process.exit(2);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'velm-io-e2e-'));
// Served from a copy taken now: other people build into the same tree, and a rebuild in the
// middle of a run would hand later steps a different bundle, or a file caught half-written.
const bundle = path.join(temp, 'dist');
fs.cpSync(args.dist, bundle, { recursive: true });
const shots = path.join(temp, 'shots');
fs.mkdirSync(shots, { recursive: true });
fs.mkdirSync(path.join(temp, 'home'), { recursive: true });
const children = new Set();
let failures = 0;

// The client modules this tests, loaded in Node for the seeding (they run in both).
const load = (name) => import(pathToFileURL(path.join(WEB, name)).href);
const { createFromPayload, uploadArchive } = await load('import.js');
const { searchBoards } = await load('search.js');
const { encodePng, crc32 } = await load('png.js');

// ── small helpers ────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, probe, { timeout = 20000, every = 100 } = {}) {
  const began = Date.now();
  let last;
  for (;;) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() - began > timeout) {
      const detail = last instanceof Error ? `: ${last.message}` : last === undefined ? '' : `: last ${JSON.stringify(last)}`;
      throw new Error(`timed out waiting for ${what}${detail}`);
    }
    await sleep(every);
  }
}

function check(condition, message, detail) {
  if (!condition) throw new Error(detail === undefined ? message : `${message} — ${JSON.stringify(detail)}`);
}

async function step(name, run) {
  const began = Date.now();
  try {
    await run();
    console.log(`ok   ${name} (${Date.now() - began} ms)`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}\n     ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n     ') : error}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function endChild(child, ms = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), ms);
  await gone;
  clearTimeout(timer);
}

// ── Miro boards, made the way Miro's clipboard and backups carry them ────────

/** A picture: a horizontal ramp of green over a fixed red and blue. */
async function picture(red, blue, width = 64, height = 48) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      rgba[at] = red;
      rgba[at + 1] = Math.round((x / width) * 255);
      rgba[at + 2] = blue;
      rgba[at + 3] = 255;
    }
  }
  return new Uint8Array(await (await encodePng(width, height, rgba)).arrayBuffer());
}

/** A stored zip, which is what a `.rtb` is. */
function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [nameText, body] of entries) {
    const name = Buffer.from(nameText);
    const crc = crc32(new Uint8Array(body));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x21, 14); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(body.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, name, Buffer.from(body));
    central.push(entry, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** A backup of board `id` (Miro's numeric id) holding one picture. */
function backup(id, name, resource, fileName, bytes) {
  return zip([
    ['board.json', Buffer.from(`{"id":${id},"name":${JSON.stringify(name)}}`)],
    ['resources.json', Buffer.from(`{"resources":[{"id":${resource},"name":${JSON.stringify(fileName)},"extension":"png","infected":false}]}`)],
    [`${resource}.png`, Buffer.from(bytes)],
  ]);
}

/** The board id as Miro's clipboard writes it: the numeric id's eight bytes, base64. */
function clipboardId(id) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(id));
  return bytes.toString('base64');
}

const widget = (type, id, json) => ({ id, type: 14, widgetData: { type, json } });

/** What Miro puts on the clipboard as `text/html` for `objects` copied from board `id`. */
function clipboard(id, objects) {
  const payload = JSON.stringify({ boardId: clipboardId(id), version: 2, data: { objects } });
  const shifted = Buffer.from(payload, 'utf8').map((byte) => (byte - 197) & 0xff);
  return `<span data-meta="&lt;--(miro-data-v1)${Buffer.from(shifted).toString('base64')}(/miro-data-v1)--&gt;"></span>`;
}

const sticky = (id, x, y, text, parent = null) => widget('sticker', id, {
  _position: { offsetPx: { x, y }, schema: parent === null ? 'canvasOffsetPx' : 'parentOffsetPx' },
  ...(parent === null ? {} : { _parent: { index: parent } }),
  size: { width: 199, height: 228 }, text: `<p>${text}</p>`, style: '{"sbc":16775070}',
});
const image = (id, x, y, resource, fileName) => widget('image', id, {
  _position: { offsetPx: { x, y }, schema: 'canvasOffsetPx' },
  crop: { x: 0, y: 0, width: 64, height: 48, shape: 'custom' },
  resource: { id: resource, name: fileName, width: 64, height: 48 },
});

// ── velmd, standalone on loopback with no token, serving the bundle ─────────

const port = await freePort();
const base = `http://127.0.0.1:${port}/`;
const velmd = spawn(args.velmd, ['serve', '--data-dir', path.join(temp, 'data'), '--web', bundle, '--port', String(port)], {
  env: { PATH: process.env.PATH, HOME: path.join(temp, 'home') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
children.add(velmd);
let velmdLog = '';
velmd.stdout.on('data', (chunk) => { velmdLog += chunk; });
velmd.stderr.on('data', (chunk) => { velmdLog += chunk; });
await until('velmd', async () => (await fetch(`${base}api/v1/boards`)).ok);
const nodeWin = { fetch: globalThis.fetch, setTimeout };

// Three Miro boards. "Pump room" and "Gearbox notes" are made here; "Hangar" is left for the
// Board menu's import, with a backup only that step attaches — so its picture can only have
// come through the panel.
const PUMP = { id: '-1234567890123456789', name: 'Reference Board', resource: '3458764500000000003' };
const GEARBOX = { id: '-555555555555555555' };
const HANGAR = { id: '-987654321098765432', name: 'Hangar from Miro', resource: '3458764500000000077' };
const warm = await picture(230, 40); // red to yellow
const cool = await picture(30, 220); // blue to cyan
await uploadArchive({ win: nodeWin, base, file: new Blob([backup(PUMP.id, PUMP.name, PUMP.resource, 'diagram.png', warm)]) });
const hangarRtb = path.join(temp, 'hangar.rtb');
fs.writeFileSync(hangarRtb, backup(HANGAR.id, HANGAR.name, HANGAR.resource, 'hangar.png', cool));

const pump = await createFromPayload({
  win: nodeWin,
  base,
  name: 'Pump room',
  html: clipboard(PUMP.id, [
    widget('frame', 0, { _position: { offsetPx: { x: 0, y: 0 }, schema: 'canvasOffsetPx' }, width: 900, height: 600, text: 'Engine bay' }),
    sticky(1, 60, 60, 'oil pump torque', 0),
    image(2, 150, 0, PUMP.resource, 'diagram.png'),
  ]),
});
const gearbox = await createFromPayload({
  win: nodeWin,
  base,
  name: 'Gearbox notes',
  html: clipboard(GEARBOX.id, [sticky(1, 0, 0, 'gearbox seal kit')]),
});
const hangarHtml = clipboard(HANGAR.id, [sticky(1, 0, 0, 'hangar door'), image(2, 300, 0, HANGAR.resource, 'hangar.png')]);
const pasteHtml = clipboard(PUMP.id, [sticky(7, 0, 0, 'pasted from miro')]);

// ── Chrome ───────────────────────────────────────────────────────────────────

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.serial = 0;
    this.waiting = new Map();
    this.listeners = new Set();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.waiting.has(message.id)) {
        const { resolve, reject } = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      } else {
        for (const listener of this.listeners) listener(message);
      }
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.serial;
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }
}

const chrome = spawn(args.chrome, [
  ...(args.headed ? [] : ['--headless=new']),
  `--user-data-dir=${path.join(temp, 'chrome')}`, '--remote-debugging-port=0', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--enable-unsafe-webgpu',
  '--lang=en-US', '--window-size=1280,800', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
children.add(chrome);
const devtools = await new Promise((resolve, reject) => {
  let said = '';
  const timer = setTimeout(() => reject(new Error(`Chrome gave no DevTools address\n${said}`)), 30000);
  chrome.stderr.on('data', (chunk) => {
    said += chunk;
    const found = /DevTools listening on (ws:\/\/\S+)/.exec(said);
    if (found) {
      clearTimeout(timer);
      resolve(found[1]);
    }
  });
});
const socket = new WebSocket(devtools);
await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
const cdp = new Cdp(socket);
const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
const problems = [];
/** Every document the page loaded, for the report when a step fails. */
const navigations = [];
cdp.listeners.add((message) => {
  if (message.sessionId !== sessionId) return;
  if (message.method === 'Page.frameNavigated' && !message.params.frame.parentId) {
    navigations.push(`${new Date().toISOString().slice(11, 23)} ${message.params.frame.url}`);
  } else if (message.method === 'Runtime.exceptionThrown') {
    const detail = message.params.exceptionDetails;
    problems.push(`exception: ${detail.exception?.description || detail.text}`);
  } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    problems.push(`console.error: ${message.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
  }
});
await cdp.send('Page.enable', {}, sessionId);
await cdp.send('Runtime.enable', {}, sessionId);
await cdp.send('DOM.enable', {}, sessionId);
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);

async function evaluate(expression) {
  const answer = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (answer.exceptionDetails) {
    throw new Error(answer.exceptionDetails.exception?.description || answer.exceptionDetails.text);
  }
  return answer.result.value;
}

async function shoot(name) {
  if (!args.keep) return;
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(shot.data, 'base64'));
}

async function press(key) {
  const keys = {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  };
  const { text, ...down } = keys[key];
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...down, ...(text ? { text } : {}) }, sessionId);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...down }, sessionId);
}

/** The board page for `board` is up: booted, drawn, and its export and history mounted. */
async function boardIsUp(board) {
  return until(`board ${board} to boot`, async () => evaluate(`(async () => {
    if (document.readyState !== 'complete') return false;
    if (new URL(location.href).searchParams.get('board') !== ${JSON.stringify(board)}) return false;
    const velm = await import('/vellum_web.js');
    const status = JSON.parse(velm.boot_status());
    if (status.state === 'failed') throw new Error('boot failed: ' + status.message);
    return status.state === 'ready' && typeof window.velmExport === 'object'
      && typeof window.velmHistory === 'object' && Boolean(document.querySelector('.velm-chrome-title'));
  })()`), { timeout: 45000, every: 200 });
}

async function openBoard(board, extra = '') {
  await cdp.send('Page.navigate', { url: `${base}index.html?board=${encodeURIComponent(board)}${extra}` }, sessionId);
  await boardIsUp(board);
}

/** The Board menu as a list of its row labels, with `—` for each rule. Leaves it open. */
async function boardMenu() {
  await evaluate(`(() => {
    const menu = document.querySelector('.velm-chrome-menu');
    if (!menu || menu.hidden) document.querySelector('.velm-chrome-title').click();
    return true;
  })()`);
  return until('the Board menu', () => evaluate(`(() => {
    const menu = document.querySelector('.velm-chrome-menu');
    if (!menu || menu.hidden || !menu.children.length) return null;
    return [...menu.children].map((node) => (node.classList.contains('velm-chrome-menu-sep')
      ? '—' : node.querySelector('.velm-chrome-menu-label').textContent));
  })()`));
}

async function chooseFromBoardMenu(label) {
  await boardMenu();
  const chose = await evaluate(`(() => {
    const row = [...document.querySelectorAll('.velm-chrome-menu .velm-chrome-menu-row')]
      .find((node) => node.textContent.trim() === ${JSON.stringify(label)});
    if (!row) return false;
    row.click();
    return true;
  })()`);
  check(chose, `the Board menu has no row "${label}"`);
}

const closeDialog = () => evaluate(`(() => {
  const close = document.querySelector('dialog.velm-io-dialog[open] .velm-io-close');
  if (close) close.click();
  return true;
})()`);

/** In the page: decode a PNG blob and count what is in it. */
const PIXELS = `async (blob) => {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0);
  const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  let transparent = 0, warm = 0, cool = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) transparent++;
    if (data[i] > 200 && data[i + 2] < 90 && data[i + 3] > 200) warm++;
    if (data[i] < 80 && data[i + 2] > 180 && data[i + 3] > 200) cool++;
  }
  const head = Array.from(new Uint8Array(await blob.slice(0, 8).arrayBuffer()));
  return { width: bitmap.width, height: bitmap.height, transparent, warm, cool, head };
}`;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

// ── the run ──────────────────────────────────────────────────────────────────

try {
  await openBoard(pump.id);

  await step('the Board menu groups Import, Export and History as the desktop’s Board menu does', async () => {
    const rows = await boardMenu();
    const at = (label) => rows.indexOf(label);
    check(at('Import from Miro…') >= 0 && at('Export…') > at('Import from Miro…') && at('History…') > at('Export…'),
      'Import, then Export, then History', rows);
    check(rows[at('Export…') - 1] === '—' && rows[at('History…') - 1] === '—', 'a rule above Export and above History', rows);
    await press('Escape');
  });

  let exported = null;
  await step('export: PNG at 1× and 2× on white, transparent and the board’s colour, pictures drawn', async () => {
    exported = await evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const io = await import('/export.js');
      const pixels = ${PIXELS};
      const loadPicture = io.pictureLoader({ win: window, doc: document, blobBase: '/api/v1/blobs/', blobSuffix: '' });
      const out = {};
      for (const [scale, background] of [[1, 'white'], [2, 'transparent'], [1, 'board']]) {
        const png = await io.exportPng(velm, { scope: 'board', scale, background }, { win: window, loadPicture });
        out[scale + background] = { ...(await pixels(png.blob)), missing: png.missing };
      }
      return out;
    })()`);
    const one = exported['1white'];
    const two = exported['2transparent'];
    check(JSON.stringify(one.head) === JSON.stringify(PNG_SIGNATURE), 'a PNG', one.head);
    check(one.missing === 0 && one.warm > 100, 'the board’s picture is in it', one);
    check(one.transparent === 0 && exported['1board'].transparent === 0, 'white and the board’s colour are opaque', exported);
    check(two.transparent > 0, 'transparent has transparent pixels', two);
    check(Math.abs(two.width - 2 * one.width) <= 2 && Math.abs(two.height - 2 * one.height) <= 2, '2× is twice the size', { one, two });
  });

  await step('export: PDF with a page per frame and its picture, fonts embedded when asked', async () => {
    const pdf = await evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const io = await import('/export.js');
      const getBlob = (hash) => io.fetchBlob(window, io.blobUrl('/api/v1/blobs/', hash, ''));
      const decodePixels = (blob) => io.decodeAt(window, document, blob, (n) => io.pictureSize(n, [0, 0], false, 3072));
      const read = async (fonts) => {
        const made = await io.exportVector(velm, { format: 'pdf', scope: 'board', background: 'white', fonts }, { win: window, getBlob, decodePixels });
        const text = new TextDecoder('latin1').decode(new Uint8Array(await made.blob.arrayBuffer()));
        return {
          head: text.slice(0, 5),
          pages: (text.match(/\\/Type\\s*\\/Page[^s]/g) || []).length,
          images: (text.match(/\\/Subtype\\s*\\/Image/g) || []).length,
          fontFile: /FontFile2/.test(text),
          missing: made.missing,
        };
      };
      return { plain: await read(false), fonts: await read(true) };
    })()`);
    check(pdf.plain.head === '%PDF-', 'a PDF', pdf.plain);
    check(pdf.plain.pages === 1, 'one page for the one frame', pdf.plain);
    check(pdf.plain.images >= 1 && pdf.plain.missing === 0, 'the picture is in it', pdf.plain);
    check(!pdf.plain.fontFile && pdf.fonts.fontFile, 'fonts embedded only when asked', pdf);
  });

  await step('export: SVG with its picture inside and a generic font after Inter', async () => {
    const svg = await evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const io = await import('/export.js');
      const getBlob = (hash) => io.fetchBlob(window, io.blobUrl('/api/v1/blobs/', hash, ''));
      const decodePixels = (blob) => io.decodeAt(window, document, blob, (n) => io.pictureSize(n, [0, 0], false, 3072));
      const made = await io.exportVector(velm, { format: 'svg', scope: 'board', background: 'none', fonts: false }, { win: window, getBlob, decodePixels });
      const text = await made.blob.text();
      const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
      return {
        wellFormed: !parsed.querySelector('parsererror'),
        embedded: /data:image\\/png;base64/.test(text),
        words: [...parsed.querySelectorAll('text')].map((node) => node.textContent).join(' '),
        families: [...new Set([...parsed.querySelectorAll('[font-family]')].map((node) => node.getAttribute('font-family')))],
        missing: made.missing,
      };
    })()`);
    check(svg.wellFormed, 'well-formed XML', svg);
    check(svg.embedded && svg.missing === 0, 'the picture is inside', svg);
    check(/oil/.test(svg.words) && /pump/.test(svg.words) && /torque/.test(svg.words), 'the sticky’s words', svg.words);
    check(svg.families.length > 0 && svg.families.every((family) => /^Inter, .*sans-serif$/.test(family)), 'Inter, then a fallback ending in sans-serif', svg.families);
  });

  await step('export: CSV, the Velm backup, and a selection on its own', async () => {
    const data = await evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const io = await import('/export.js');
      const pixels = ${PIXELS};
      const csv = await (await io.exportData(velm, { format: 'csv', scope: 'board' }, { win: window })).blob.text();
      const backup = (await io.exportData(velm, { format: 'velm' }, { win: window })).blob;
      const found = JSON.parse(velm.find('oil pump'));
      velm.focus_match(found.matches[0].item);
      const selected = velm.velm_select_match(found.matches[0].item);
      const loadPicture = io.pictureLoader({ win: window, doc: document, blobBase: '/api/v1/blobs/', blobSuffix: '' });
      const png = await io.exportPng(velm, { scope: 'selection', scale: 1, background: 'white' }, { win: window, loadPicture });
      const selectionCsv = await (await io.exportData(velm, { format: 'csv', scope: 'selection' }, { win: window })).blob.text();
      return {
        rows: csv.trim().split('\\n').length,
        sticky: /oil pump torque/.test(csv),
        backup: backup.size,
        selected,
        selection: await pixels(png.blob),
        selectionRows: selectionCsv.trim().split('\\n').length,
      };
    })()`);
    check(data.sticky && data.rows >= 4, 'a row per item under a header', data);
    check(data.backup > 100, 'a backup with the board in it', data);
    check(data.selected === true, 'the sticky selected', data);
    check(Math.abs(data.selection.width - 199) <= 2 && Math.abs(data.selection.height - 228) <= 2, 'only the sticky, at its own size', data.selection);
    check(data.selectionRows === 2, 'the header and the sticky', data);
  });

  await step('export: the Board menu’s Export… opens the dialog', async () => {
    await chooseFromBoardMenu('Export…');
    await until('the export dialog', () => evaluate(`Boolean(document.querySelector('dialog.velm-io-dialog[open]'))`));
    await shoot('export-dialog');
    await closeDialog();
    await until('the dialog to close', () => evaluate(`!document.querySelector('dialog.velm-io-dialog[open]')`));
  });

  await step('export: “Exported” only once a host saved it; a cancel says nothing; a failure says why (QA-2)', async () => {
    // A stand-in host on the page (what `viewer.js` does under `files: "host"`), and a catcher
    // for download links, so nothing reaches a real Downloads folder.
    await evaluate(`(() => {
      window.__save = { mode: 'handed', asked: [], downloads: [] };
      window.addEventListener('velm:save-file', (event) => {
        const save = window.__save;
        if (save.mode === 'handed') return;
        save.asked.push(event.detail.name);
        event.preventDefault();
        event.detail.saving = save.mode === 'saved' ? Promise.resolve(true)
          : save.mode === 'cancelled' ? Promise.resolve(false)
          : Promise.reject(new Error('Permission denied (os error 13)'));
      });
      document.addEventListener('click', (event) => {
        const link = event.target && event.target.closest ? event.target.closest('a[download]') : null;
        if (!link) return;
        event.preventDefault();
        window.__save.downloads.push(link.download);
      }, true);
      return true;
    })()`);
    const toast = () => evaluate(`(() => {
      const node = document.querySelector('.velm-state-toast');
      return node ? { hidden: node.hidden, text: node.textContent, tone: node.dataset.tone || '',
        live: node.getAttribute('aria-live'), line: document.getElementById('velm-status').textContent } : null;
    })()`);
    const exportCsv = async (mode) => {
      await evaluate(`(() => {
        window.__save.mode = ${JSON.stringify(mode)};
        const node = document.querySelector('.velm-state-toast');
        if (node) { node.hidden = true; }
        window.velmExport.open({ scope: 'board' });
        return true;
      })()`);
      await until('the export dialog', () => evaluate(`Boolean(document.querySelector('dialog.velm-io-dialog[open] input[type=radio][value=csv]'))`));
      await evaluate(`(() => {
        const dialog = document.querySelector('dialog.velm-io-dialog[open]');
        dialog.querySelector('input[type=radio][value=csv]').click();
        dialog.querySelector('.velm-io-btn[data-kind=primary]').click();
        return true;
      })()`);
      await until('the dialog to close', () => evaluate(`!document.querySelector('dialog.velm-io-dialog[open]')`));
    };
    const quiet = async (what) => {
      // Long enough for a promise that settled at once and a MutationObserver turn, many times.
      await sleep(700);
      const now = await toast();
      check(now && now.hidden && !/Exported|Backed up|could not/i.test(now.line), `${what}: nothing is said`, now);
    };

    await exportCsv('handed');
    const handed = await evaluate('window.__save.downloads.slice()');
    check(handed.length === 1 && /\.csv$/.test(handed[0]), 'a download link was clicked', handed);
    await quiet('a download, which no browser confirms');
    const name = handed[0];

    await exportCsv('cancelled');
    await quiet('the save panel closed');

    await exportCsv('saved');
    let shown = await until('the saved toast', async () => {
      const now = await toast();
      return now && !now.hidden ? now : null;
    });
    check(shown.text === `Exported ${name}.` && shown.tone === '' && shown.live === 'polite', 'the desktop’s words, plainly', shown);

    // The same words again are a second export, and are said again.
    await exportCsv('saved');
    shown = await until('the second saved toast', async () => {
      const now = await toast();
      return now && !now.hidden ? now : null;
    });
    check(shown.text === `Exported ${name}.`, 'said again', shown);

    await exportCsv('failed');
    shown = await until('the failure toast', async () => {
      const now = await toast();
      return now && !now.hidden && now.tone ? now : null;
    });
    check(shown.text === `Could not save ${name}: Permission denied (os error 13).`, 'what failed, and why', shown);
    check(shown.tone === 'error' && shown.live === 'assertive', 'worn as a failure, read out at once', shown);
    const badge = await evaluate(`getComputedStyle(document.querySelector('.velm-state-toast'), '::before').content`);
    check(badge === '"!"', 'the danger mark before the words', badge);
    await shoot('export-failed-toast');

    await exportCsv('saved');
    shown = await until('a plain toast after the failure', async () => {
      const now = await toast();
      return now && !now.hidden && !now.tone ? now : null;
    });
    check(shown.text === `Exported ${name}.` && shown.live === 'polite', 'the failure’s tone does not stick', shown);
    const asked = await evaluate('window.__save.asked.slice()');
    check(asked.length === 5 && asked.every((n) => n === name), 'the host was asked for the same file each time', asked);
  });

  await step('import: ⌘V of a Miro board lands in the open board, selected', async () => {
    const pasted = await evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const before = JSON.parse(velm.velm_export_info('board')).items;
      const data = new DataTransfer();
      data.setData('text/html', ${JSON.stringify(pasteHtml)});
      data.setData('text/plain', 'pasted from miro');
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      document.querySelector('canvas').dispatchEvent(event);
      const status = () => (document.getElementById('velm-status') || {}).textContent || '';
      for (let i = 0; i < 200 && !/Imported/.test(status()); i++) await new Promise((r) => setTimeout(r, 50));
      return {
        taken: event.defaultPrevented,
        before,
        after: JSON.parse(velm.velm_export_info('board')).items,
        status: status(),
        selected: velm.velm_selection_count(),
      };
    })()`);
    check(pasted.taken, 'the paste was taken from the board’s own paste', pasted);
    check(/Imported 1 item from Miro/.test(pasted.status), 'said so', pasted);
    check(pasted.after === pasted.before + 1 && pasted.selected === 1, 'one item more, selected', pasted);
  });

  let wipe = null;
  await step('history: keep a version, delete everything, preview it, restore it as one undo step', async () => {
    wipe = await evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const h = await import('/history.js');
      const api = location.origin + '/';
      const id = new URL(location.href).searchParams.get('board');
      const out = {};
      out.flushed = await h.flushEdits(velm, { win: window });
      out.kept = await h.savePoint(window, api, id, null, 'Before the wipe');
      out.itemsBefore = JSON.parse(velm.velm_export_info('board')).items;
      velm.velm_select_all();
      velm.velm_delete_selection();
      out.itemsAfterDelete = JSON.parse(velm.velm_export_info('board')).items;
      out.flushedAfterDelete = await h.flushEdits(velm, { win: window });
      const points = await h.listPoints(window, api, id, null);
      const point = points.find((p) => p.id === out.kept.id);
      out.point = point && { label: point.label, items: point.items };
      const opened = JSON.parse(velm.velm_point_open(await h.readPoint(window, api, id, null, point.id)));
      out.opened = { ok: opened.ok, items: opened.items, changes: opened.changes, pictures: (opened.pictures || []).length };
      out.sentence = h.changesSentence(opened.changes, opened.title);
      for (const hash of opened.pictures || []) {
        const bytes = await (await fetch('/api/v1/blobs/' + encodeURIComponent(hash))).arrayBuffer();
        velm.velm_point_put_image(hash, new Uint8Array(bytes));
      }
      const preview = velm.velm_point_preview();
      const parsed = new DOMParser().parseFromString(preview, 'image/svg+xml');
      out.preview = {
        wellFormed: !parsed.querySelector('parsererror'),
        picture: Boolean(parsed.querySelector('image')),
        words: /torque/.test(preview),
        families: [...new Set([...parsed.querySelectorAll('[font-family]')].map((node) => node.getAttribute('font-family')))],
      };
      out.restored = await h.restoreOpened(velm, point, {
        win: window,
        keepNow: (label) => h.savePoint(window, api, id, null, label).then(() => { out.keptNow = label; }),
      });
      out.itemsRestored = JSON.parse(velm.velm_export_info('board')).items;
      velm.velm_point_close();
      out.labelsAfter = (await h.listPoints(window, api, id, null)).map((p) => p.label);
      out.undo = velm.velm_undo();
      out.itemsAfterUndo = JSON.parse(velm.velm_export_info('board')).items;
      out.redo = velm.velm_redo();
      out.itemsAfterRedo = JSON.parse(velm.velm_export_info('board')).items;
      out.flushedAfterRedo = await h.flushEdits(velm, { win: window });
      return out;
    })()`);
    check(wipe.flushed && wipe.kept && wipe.kept.id, 'a version kept', wipe);
    check(wipe.itemsBefore === 4 && wipe.itemsAfterDelete === 0, 'everything deleted', wipe);
    check(wipe.point && wipe.point.label === 'Before the wipe' && wipe.point.items === 4, 'the version listed with its items', wipe.point);
    check(wipe.opened.ok && wipe.opened.changes.brought_back === 4 && wipe.opened.changes.removed === 0, 'it brings the four back', wipe.opened);
    check(wipe.sentence === 'Restoring brings back 4 items.', 'said in a sentence', wipe.sentence);
    check(wipe.preview.wellFormed && wipe.preview.picture && wipe.preview.words, 'a preview with the picture and the words', wipe.preview);
    check(wipe.preview.families.every((family) => /sans-serif$/.test(family)), 'the preview’s words fall back to a sans-serif, never Times', wipe.preview.families);
    check(wipe.restored.ok && wipe.restored.changed && wipe.itemsRestored === 4, 'restored', wipe.restored);
    check(/^Before restoring the version from /.test(wipe.keptNow) && wipe.labelsAfter.includes(wipe.keptNow), 'the board before the restore kept as a version', wipe);
    check(wipe.itemsAfterUndo === 0 && wipe.itemsAfterRedo === 4, 'one undo takes the restore back, one redo brings it again', wipe);
    check(wipe.flushedAfterRedo, 'the server has it all');
  });

  await step('history: the dialog lists the versions, and the one restored from is the board as it is now', async () => {
    await chooseFromBoardMenu('History…');
    await until('the versions', () => evaluate(`document.querySelectorAll('.velm-history-point').length >= 3`));
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('.velm-history-point')].find((node) => /Before the wipe/.test(node.textContent));
      row.click();
      return true;
    })()`);
    const shown = await until('its preview', () => evaluate(`(() => {
      const img = document.querySelector('.velm-history-frame img');
      if (!img || !img.complete || !img.naturalWidth) return null;
      const changes = document.querySelector('.velm-history-changes').textContent;
      if (!changes) return null;
      const restore = [...document.querySelectorAll('dialog.velm-io-dialog[open] button')].find((node) => node.textContent === 'Restore this version');
      return { changes, restoreDisabled: Boolean(restore && restore.disabled), time: document.querySelector('.velm-history-time').textContent };
    })()`));
    await shoot('history-dialog');
    check(shown.changes === 'This is the board as it is now.', 'a board just restored from a version is that version', shown);
    check(shown.restoreDisabled, 'nothing to restore', shown);
    check(/^(1[0-2]|[1-9]):[0-5]\d\s(AM|PM)$/.test(shown.time), 'en-US’s own 12-hour clock, the hour not padded', shown.time);
    await closeDialog();
  });

  await step('history: times follow the clock the host says, 24-hour or 12-hour', async () => {
    const timeWith = async (clock) => {
      await evaluate(`(() => { document.documentElement.dataset.velmClock = ${JSON.stringify(clock)}; return true; })()`);
      await chooseFromBoardMenu('History…');
      const time = await until('the versions', () => evaluate(`(() => {
        const node = document.querySelector('dialog.velm-io-dialog[open] .velm-history-time');
        return node && node.textContent;
      })()`));
      await closeDialog();
      await until('the dialog to close', () => evaluate(`!document.querySelector('dialog.velm-io-dialog[open]')`));
      return time;
    };
    const day = await timeWith('24');
    const twelve = await timeWith('12');
    await evaluate(`(() => { delete document.documentElement.dataset.velmClock; return true; })()`);
    check(/^([01]\d|2[0-3]):[0-5]\d$/.test(day), '24-hour', day);
    check(/^(1[0-2]|[1-9]):[0-5]\d\s(AM|PM)$/.test(twelve), '12-hour', twelve);
  });

  await step('find: a board opened on a search hit shows the item, selected, with the bar on the words', async () => {
    // Asked after the restore: Loro re-creates deleted items under new ids, and the server's
    // index follows them once the edits are in.
    const item = await until('the hit to be on the board', async () => {
      const found = await searchBoards({ base, query: 'oil pump', fetch: globalThis.fetch });
      const hit = found.results.find((result) => result.board === pump.id);
      if (!hit) return null;
      const scene = await evaluate(`(async () => (await import('/vellum_web.js')).velm_scene_of(${JSON.stringify(hit.item)}))()`);
      return scene >= 0 ? hit.item : null;
    });
    await openBoard(pump.id, `&item=${encodeURIComponent(item)}&find=${encodeURIComponent('oil pump')}`);
    const arrived = await until('the arrival', () => evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const panel = document.querySelector('.velm-find-panel');
      const input = document.querySelector('.velm-find-input');
      const state = {
        open: Boolean(panel && !panel.hidden),
        query: input && input.value,
        marked: document.querySelectorAll('.velm-find-item[aria-current="true"]').length,
        selected: velm.velm_selection_count(),
      };
      return state.open && state.marked === 1 && state.selected === 1 ? state : null;
    })()`));
    check(arrived.query === 'oil pump', 'the words in the bar', arrived);
  });

  await step('find: All boards finds words on another board, and Enter twice opens it there', async () => {
    await evaluate(`(() => {
      [...document.querySelectorAll('.velm-find-scope-btn')].find((node) => node.textContent === 'All boards').click();
      const input = document.querySelector('.velm-find-input');
      input.focus();
      input.select();
      return true;
    })()`);
    await cdp.send('Input.insertText', { text: 'seal kit' }, sessionId);
    // Switching to All boards searches the words already there at once, so the list shows
    // "oil pump" first; the answer to the new words replaces it.
    const listed = await until('the matches from every board', () => evaluate(`(() => {
      const hits = [...document.querySelectorAll('.velm-find-panel .velm-search-hit')];
      if (!hits.length || !hits.every((node) => /seal kit/.test(node.textContent))) return null;
      return {
        hits: hits.length,
        boards: [...document.querySelectorAll('.velm-find-panel .velm-search-board-name')].map((node) => node.textContent),
        scope: document.querySelector('.velm-find-scope-btn[aria-checked="true"]').textContent,
      };
    })()`));
    await shoot('find-all-boards');
    check(listed.scope === 'All boards' && listed.hits === 1 && listed.boards[0] === 'Gearbox notes', 'one match, on Gearbox notes', listed);
    await press('Enter');
    const marked = await until('the first Enter to mark the row', () => evaluate(
      `document.querySelectorAll('.velm-find-panel .velm-search-hit[aria-current="true"]').length`));
    check(marked === 1, 'one row marked');
    await press('Enter');
    await boardIsUp(gearbox.id);
    const arrived = await until('the arrival on the other board', () => evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const input = document.querySelector('.velm-find-input');
      const state = { query: input && input.value, selected: velm.velm_selection_count() };
      return state.selected === 1 ? state : null;
    })()`));
    check(arrived.query === 'seal kit', 'the words came along', arrived);
  });

  await step('import: Import from Miro… with a .rtb makes a new board with its pictures, and opens it', async () => {
    await chooseFromBoardMenu('Import from Miro…');
    await until('the import panel', () => evaluate(`Boolean(document.querySelector('dialog.velm-io-dialog[open] .velm-import-file'))`));
    const { result } = await cdp.send('Runtime.evaluate', { expression: `document.querySelector('.velm-import-file')` }, sessionId);
    await cdp.send('DOM.setFileInputFiles', { files: [hangarRtb], objectId: result.objectId }, sessionId);
    const attached = await until('the backup to attach', () => evaluate(`(() => {
      const said = [...document.querySelectorAll('.velm-import-said')].map((node) => node.textContent).find((text) => /backup/.test(text));
      return said && !/Uploading/.test(said) ? said : null;
    })()`));
    check(attached === `Attached the backup for “${HANGAR.name}”.`, 'attached', attached);
    await evaluate(`(() => {
      const data = new DataTransfer();
      data.setData('text/html', ${JSON.stringify(hangarHtml)});
      data.setData('text/plain', 'hangar door');
      document.querySelector('.velm-import-paste').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      return true;
    })()`);
    const ready = await until('the paste to be read', () => evaluate(`(() => {
      const said = [...document.querySelectorAll('.velm-import-said')].map((node) => node.textContent).find((text) => /^Ready/.test(text));
      return said ? { said, name: document.querySelector('.velm-import-name input').value } : null;
    })()`));
    await shoot('import-panel');
    check(ready.said === `Ready: 2 items from Miro board “${HANGAR.name}”.`, 'read what was copied', ready);
    check(ready.name === HANGAR.name, 'the backup named the board', ready);
    const from = await evaluate(`new URL(location.href).searchParams.get('board')`);
    await evaluate(`(() => {
      [...document.querySelectorAll('dialog.velm-io-dialog[open] button')].find((node) => node.textContent === 'Create and paste').click();
      return true;
    })()`);
    const made = await until('the new board to open', () => evaluate(`(() => {
      const board = new URL(location.href).searchParams.get('board');
      return board && board !== ${JSON.stringify(from)} ? board : null;
    })()`), { timeout: 30000 });
    await boardIsUp(made);
    const board = await evaluate(`(async () => {
      const velm = await import('/vellum_web.js');
      const io = await import('/export.js');
      const pixels = ${PIXELS};
      const loadPicture = io.pictureLoader({ win: window, doc: document, blobBase: '/api/v1/blobs/', blobSuffix: '' });
      const png = await io.exportPng(velm, { scope: 'board', scale: 1, background: 'white' }, { win: window, loadPicture });
      return {
        items: JSON.parse(velm.velm_export_info('board')).items,
        title: document.querySelector('.velm-chrome-name').textContent,
        picture: { ...(await pixels(png.blob)), missing: png.missing },
      };
    })()`);
    check(board.items === 2 && board.title === HANGAR.name, 'the new board, named from the backup', board);
    check(board.picture.missing === 0 && board.picture.cool > 100, 'its picture came from the backup', board.picture);
  });
} catch (error) {
  failures += 1;
  console.log(`FAIL the run stopped: ${error && error.stack ? error.stack : error}`);
}

// ── the end ──────────────────────────────────────────────────────────────────

// An exception in one of the modules this tests is a failure; anything else is reported.
const ours = /\/(export|history|import|search|find|png)\.js/;
for (const problem of problems) {
  console.log(`# ${problem.split('\n')[0]}`);
  if (/^exception/.test(problem) && ours.test(problem)) failures += 1;
}
socket.close();
for (const child of children) await endChild(child);
if (args.keep) {
  console.log(`# kept: ${temp} (screenshots in ${shots})`);
} else {
  try {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.log(`# could not remove ${temp}: ${error.message}`);
  }
}
if (failures) {
  console.log(`# pages loaded:\n${navigations.slice(-8).map((line) => `#   ${line}`).join('\n')}`);
  if (velmdLog.trim()) console.log(`# velmd said:\n${velmdLog.trim().split('\n').slice(-20).join('\n')}`);
  console.log(`# ${failures} failed`);
  process.exit(1);
}
console.log('# all passed');
