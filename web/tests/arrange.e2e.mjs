#!/usr/bin/env node
// Edit ▸ Arrange, Zoom to selection, Save as… and the clipboard between board tabs, in a real
// browser against a real velmd — `web/arrange.js` and `crates/vellum-web/src/arrange.rs` over
// `vellum_project::arrange` (VP-ARRANGE). Every row of `docs/embed/qa-velm.md` this closes is a
// step here: the menus by a real right-click and real hovers, the chords by real keys, one undo
// per command by a real ⌘Z, the group carried by a real drag and resized by a real grip, the
// copy between two tabs (two pages of one browser) and between two servers (two origins).
//
//   node web/tests/arrange.e2e.mjs [--velmd <path>] [--chrome <path>] [--dist web/dist] [--keep]
//
// Needs a built bundle (`scripts/build-web.sh`), a built velmd (`cargo build -p velmd`) and a
// Chrome with WebGPU (headless works). Only Node's own modules.
//
// What the board did is read back from the wasm module's reports — `velm_arrange_items` (every
// item, paint order, parent, centre and size), `camera_report`, `velm_clip_report` — never from
// pixels.
//
// ⚠ It never touches a real Velm folder, nor the computer's clipboard. velmd gets data folders,
// and Chrome a profile, under the system's temporary directory, removed at the end. The menu's
// Copy and Cut call `execCommand`, which would write the real pasteboard: each page's
// `execCommand('copy' | 'cut')` raises the same `copy`/`cut` event at the same element with a
// `DataTransfer` of its own instead, so every listener runs exactly as it does for the real one
// and what they put on the clipboard is read from that `DataTransfer`. ⌘C and ⌘V are raised the
// same way: a pasteboard is the one thing a fixture may not share with the person at the desk.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

// ── arguments ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { velmd: null, chrome: null, dist: path.join(REPO, 'web', 'dist'), keep: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--velmd') out.velmd = argv[++i];
    else if (arg === '--chrome') out.chrome = argv[++i];
    else if (arg === '--dist') out.dist = path.resolve(argv[++i]);
    else if (arg === '--keep') out.keep = true;
    else if (arg === '--only') out.only = argv[++i];
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!out.velmd) {
    const target = process.env.CARGO_TARGET_DIR || path.join(REPO, 'target');
    out.velmd = path.join(target, 'debug', process.platform === 'win32' ? 'velmd.exe' : 'velmd');
  }
  if (!out.chrome) {
    out.chrome =
      process.env.CHROME ||
      {
        darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      }[process.platform] ||
      'google-chrome';
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
for (const [what, file] of [
  ['velmd', args.velmd],
  ['Chrome', args.chrome],
  ['the bundle', path.join(args.dist, 'index.html')],
  ['arrange.js in the bundle', path.join(args.dist, 'arrange.js')],
]) {
  if (!fs.existsSync(file)) {
    console.error(`arrange.e2e: ${what} is not at ${file}.`);
    process.exit(2);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'velm-arrange-e2e-'));
const children = new Set();
const shots = [];
let passed = 0;
let failed = 0;

// ── small helpers ────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const J = (value) => JSON.stringify(value);

async function until(what, probe, { timeout = 10000, every = 50 } = {}) {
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
      const detail = last instanceof Error ? `: ${last.message}` : last === undefined ? '' : `: last ${J(last)}`;
      throw new Error(`timed out waiting for ${what}${detail}`);
    }
    await sleep(every);
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const near = (a, b, tolerance = 0.01) => Math.abs(a - b) <= tolerance;

/** One named check. A failure is reported and the run goes on: later steps say more. */
async function step(name, run) {
  // `--only <words>`: that step and the boot, for working on one row.
  if (args.only && !name.startsWith('boot') && !name.includes(args.only)) return;
  const began = Date.now();
  try {
    await run();
    passed += 1;
    console.log(`ok   ${name} (${Date.now() - began} ms)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n     ') : error}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** velmd serving the bundle itself on loopback with no token: the standalone page. */
async function startVelmd(name) {
  const dataDir = path.join(temp, name);
  fs.mkdirSync(dataDir);
  const port = await freePort();
  const env = { ...process.env };
  delete env.VELMD_TOKEN;
  const child = spawn(args.velmd, ['serve', '--data-dir', dataDir, '--port', String(port), '--web', args.dist], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  child.log = '';
  child.stderr.on('data', (chunk) => {
    child.log += chunk;
  });
  child.stdout.resume();
  child.on('exit', () => children.delete(child));
  const base = `http://127.0.0.1:${port}/`;
  await until('velmd', async () => (await fetch(`${base}api/v1/health`)).ok, { timeout: 30000 });
  return { child, base };
}

async function newBoard(base, title) {
  const response = await fetch(`${base}api/v1/boards`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: title });
  check(response.ok, `making ${title}: ${response.status}`);
  return (await response.json()).id;
}

async function boardsOn(base) {
  const response = await fetch(`${base}api/v1/boards`, { cache: 'no-store' });
  check(response.ok, `listing boards: ${response.status}`);
  return response.json();
}

// ── Chrome over the DevTools protocol ────────────────────────────────────────

const CDP_TIMEOUT_MS = 90_000;

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.serial = 0;
    this.waiting = new Map();
    this.listeners = new Set();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined) {
        const waiter = this.waiting.get(message.id);
        if (!waiter) return;
        this.waiting.delete(message.id);
        if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
        else waiter.resolve(message.result);
      } else {
        for (const listener of this.listeners) listener(message);
      }
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`could not reach ${url}`)), { once: true });
    });
    return new Cdp(socket);
  }

  send(method, params = {}, sessionId = undefined) {
    this.serial += 1;
    const id = this.serial;
    this.socket.send(J({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiting.delete(id)) reject(new Error(`${method}: no answer in ${CDP_TIMEOUT_MS / 1000} s`));
      }, CDP_TIMEOUT_MS);
      timer.unref();
      this.waiting.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  close() {
    this.socket.close();
  }
}

async function launchChrome() {
  const profile = path.join(temp, 'chrome');
  fs.mkdirSync(profile);
  const flags = [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--enable-unsafe-webgpu',
    // Two board tabs at once: neither is throttled for being behind the other.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--window-size=1280,800',
    'about:blank',
  ];
  const child = spawn(args.chrome, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  children.add(child);
  child.on('exit', () => children.delete(child));
  const url = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not open its DevTools port\n${buffer}`)), 30000);
    child.stderr.on('data', (chunk) => {
      buffer += chunk;
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    });
  });
  return { child, cdp: await Cdp.connect(url) };
}

/** One page at 1280 × 800 and device-pixel ratio 1, so CSS and physical pixels agree. */
async function openPage(cdp, name) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = { cdp, sessionId, targetId, name, exceptions: [], console: [] };
  cdp.listeners.add((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      page.exceptions.push(`${details.exception?.description || details.text} (${details.url || ''}:${details.lineNumber})`);
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      page.console.push(message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
    }
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
  return page;
}

async function front(page) {
  await page.cdp.send('Page.bringToFront', {}, page.sessionId);
}

/**
 * The page's `execCommand('copy' | 'cut')`, and ⌘C / ⌘V, without the computer's pasteboard:
 * see the header. Installed before any script of the page runs.
 */
const NO_PASTEBOARD = `(() => {
  window.__clipboard = [];
  const real = Document.prototype.execCommand;
  Document.prototype.execCommand = function (command, ...rest) {
    if (command === 'copy' || command === 'cut') {
      const data = new DataTransfer();
      const target = this.activeElement || this.body;
      target.dispatchEvent(new ClipboardEvent(command, { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
      const record = {};
      for (const type of data.types) record[type] = data.getData(type);
      window.__clipboard.push(record);
      return true;
    }
    return real.call(this, command, ...rest);
  };
})();`;

async function navigate(page, url) {
  await page.cdp.send('Runtime.evaluate', { expression: 'window.__stale = true' }, page.sessionId);
  await page.cdp.send('Page.navigate', { url }, page.sessionId);
  await until('the new page', async () => {
    const answer = await page.cdp.send(
      'Runtime.evaluate',
      { expression: "!window.__stale && document.readyState === 'complete'", returnByValue: true },
      page.sessionId,
    );
    return answer.result && answer.result.value === true;
  }, { timeout: 30000 });
}

/**
 * Runs `body` (statements; `return` a JSON value) in the page, with `m` — the page's own wasm
 * module — and `q`, `qa`, `box(node)` and `shown(node)`.
 */
async function js(page, body) {
  const expression = `(async () => {
    const m = await import('/vellum_web.js');
    const q = (s, root = document) => root.querySelector(s);
    const qa = (s, root = document) => [...root.querySelectorAll(s)];
    const box = (n) => {
      if (!n) return null;
      const r = n.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2, right: r.right, bottom: r.bottom };
    };
    const shown = (n) => Boolean(n) && !n.hidden && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
    ${body}
  })()`;
  const answer = await page.cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    page.sessionId,
  );
  if (answer.exceptionDetails) {
    throw new Error(`in ${page.name}: ${answer.exceptionDetails.exception?.description || answer.exceptionDetails.text}`);
  }
  return answer.result.value;
}

// ── real input ───────────────────────────────────────────────────────────────

const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
/** The board's chord modifier: ⌘ on a Mac, Ctrl elsewhere. */
const COMMAND = process.platform === 'darwin' ? MOD.meta : MOD.ctrl;

async function mouse(page, type, x, y, { button = 'left', buttons = 0, clickCount = 0, modifiers = 0 } = {}) {
  await page.cdp.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount, modifiers }, page.sessionId);
}

async function hover(page, x, y, modifiers = 0) {
  await mouse(page, 'mouseMoved', x, y, { button: 'none', modifiers });
}

async function click(page, x, y, { modifiers = 0, button = 'left', count = 1 } = {}) {
  await hover(page, x, y, modifiers);
  const held = button === 'left' ? 1 : button === 'right' ? 2 : 4;
  for (let n = 1; n <= count; n++) {
    await mouse(page, 'mousePressed', x, y, { button, buttons: held, clickCount: n, modifiers });
    await mouse(page, 'mouseReleased', x, y, { button, buttons: 0, clickCount: n, modifiers });
  }
}

async function drag(page, from, to, { steps = 14 } = {}) {
  await hover(page, from[0], from[1]);
  await mouse(page, 'mousePressed', from[0], from[1], { buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await mouse(page, 'mouseMoved', from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, { buttons: 1 });
    await sleep(12);
  }
  await mouse(page, 'mouseReleased', to[0], to[1], { buttons: 0, clickCount: 1 });
}

const KEYS = {
  Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 },
  Enter: { code: 'Enter', vk: 13 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ']': { code: 'BracketRight', vk: 221, shifted: '}' },
  '[': { code: 'BracketLeft', vk: 219, shifted: '{' },
  2: { code: 'Digit2', vk: 50, shifted: '@' },
};

/** One key, down and up: a named key, a bracket, `2`, or a letter. */
async function key(page, k, modifiers = 0) {
  let code;
  let vk;
  let name = k;
  let text;
  const shift = Boolean(modifiers & MOD.shift);
  if (KEYS[k]) {
    ({ code, vk } = KEYS[k]);
    if (shift && KEYS[k].shifted) name = KEYS[k].shifted;
  } else if (/^[a-z]$/i.test(k)) {
    vk = k.toUpperCase().charCodeAt(0);
    code = `Key${k.toUpperCase()}`;
    name = shift ? k.toUpperCase() : k.toLowerCase();
    if (!(modifiers & (MOD.meta | MOD.ctrl))) text = name;
  } else {
    throw new Error(`no key ${k}`);
  }
  if (k === 'Enter') text = '\r';
  const base = { key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) }, page.sessionId);
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, page.sessionId);
}

async function typeText(page, text) {
  await page.cdp.send('Input.insertText', { text }, page.sessionId);
}

async function screenshot(page, name) {
  const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
  const file = path.join(temp, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  shots.push(file);
}

// ── the board, as the tests read and write it ────────────────────────────────

/** A board page, booted and editable, with its helpers. */
function boardOf(page) {
  const ask = (body) => js(page, body);
  const b = {
    page,
    ask,
    /** Every item, paint order, as `velm_arrange_items` reports it. */
    items: () => until('the items report', async () => {
      const answer = await ask(`return JSON.parse(m.velm_arrange_items());`);
      return answer && answer.ok ? answer.items : false;
    }),
    selected: async () => (await b.items()).filter((item) => item.selected).map((item) => item.id),
    order: async () => (await b.items()).filter((item) => item.kind !== 'group').map((item) => item.id),
    context: () => until('the context', async () => {
      const answer = await ask(`return JSON.parse(m.velm_arrange_context());`);
      return answer && answer.ok ? answer : false;
    }),
    select: async (ids) => {
      const count = await ask(`return m.velm_arrange_select(${J(J(ids))});`);
      check(count === ids.length, `selected ${count} of ${ids.length}`);
    },
    undo: () => ask(`return m.velm_undo();`),
    redo: () => ask(`return m.velm_redo();`),
    camera: async () => {
      const [zoom, x, y] = (await until('the camera', async () => {
        const report = await ask(`return m.camera_report();`);
        return report && report !== 'busy' && report !== 'none' ? report : false;
      })).split(' ').map(Number);
      return { zoom, x, y };
    },
    /** World → client CSS pixels (ratio 1): `Camera::world_to_screen` over the canvas's box. */
    toScreen: async (wx, wy) => {
      const camera = await b.camera();
      const canvas = await ask(`return box(q('#canvas'));`);
      return [(wx - camera.x) * camera.zoom + canvas.x + canvas.w / 2, (wy - camera.y) * camera.zoom + canvas.y + canvas.h / 2];
    },
    /** Empty the board, locks and all, and forget the selection. */
    clear: async () => {
      await ask(`m.velm_select_all(); m.style_selection(JSON.stringify({ locked: false })); m.velm_delete_selection(); return true;`);
      await until('an empty board', async () => (await b.items()).length === 0);
    },
    /**
     * Stickies at world centres and sizes: `[{ x, y, w, h, text }]`. Answers their document
     * ids, in that order (which is their paint order, back to front).
     */
    seed: async (specs) => ask(`
      const made = [];
      const canvas = box(q('#canvas'));
      for (const s of ${J(specs)}) {
        m.velm_note_paste_aim(canvas.cx, canvas.cy);
        if (m.velm_paste_text(s.text || 'note') !== 1) throw new Error('the sticky was not made');
        for (const change of [{ size: { w: s.w, h: s.h } }, { position: { x: s.x, y: s.y } }]) {
          const said = m.transform_selection(JSON.stringify(change));
          if (said) throw new Error(said);
        }
        const all = JSON.parse(m.velm_arrange_items()).items;
        made.push(all.find((item) => item.selected).id);
      }
      m.velm_arrange_select('[]');
      // A known view: the board fitted, then 100% about the middle, as the zoom menu's 100%.
      m.fit_board();
      const css = Number(m.camera_report().split(' ')[3]);
      if (css > 0) m.zoom_by(1 / css);
      return made;`),
    byId: async () => new Map((await b.items()).map((item) => [item.id, item])),
    /** The board as a comparable value: ids, kinds, parents and geometry, in paint order. */
    shape: async () => (await b.items()).map(({ id, kind, parent, x, y, w, h, locked }) => (
      [id, kind, parent, Math.round(x * 100) / 100, Math.round(y * 100) / 100, Math.round(w * 100) / 100, Math.round(h * 100) / 100, locked]
    )),
    menuShown: () => ask(`return shown(q('.velm-tools-menu:not(.velm-arrange-sub)'));`),
    subShown: () => ask(`return shown(q('.velm-arrange-sub'));`),
    status: () => ask(`const n = q('#velm-status'); return n ? { text: n.textContent, tone: n.dataset.velmTone || '' } : null;`),
  };
  return b;
}

/** Right-click a world point: the selection's menu when it is on a selected item. */
async function menuAt(b, wx, wy) {
  const [x, y] = await b.toScreen(wx, wy);
  await click(b.page, x, y, { button: 'right' });
  await until('the menu', b.menuShown);
  return [x, y];
}

/** Hover *Arrange ▸* and answer the submenu's rows, as drawn. */
async function openArrange(b) {
  const row = await b.ask(`return box(q('.velm-tools-menu [data-row="arrange"]'));`);
  check(row, 'no Arrange row on the menu');
  await hover(b.page, row.cx, row.cy);
  await until('the Arrange submenu', b.subShown);
  return b.ask(`return qa('.velm-arrange-sub > *').map((n) => n.classList.contains('velm-tools-sep') ? 'sep' : {
    id: n.dataset.arrange, label: n.querySelector('.velm-tools-row-label').textContent,
    key: (n.querySelector('.velm-tools-row-key') || {}).textContent || '', disabled: n.disabled, title: n.title, box: box(n) });`);
}

/** Right-click on `at`, Arrange ▸, and a row by its label: the whole of a menu command. */
async function fromArrange(b, at, label) {
  await menuAt(b, at[0], at[1]);
  const rows = await openArrange(b);
  const row = rows.find((r) => r !== 'sep' && r.label === label);
  check(row, `no ${label} row in Arrange ▸ (${J(rows.map((r) => (r === 'sep' ? '—' : r.label)))})`);
  check(!row.disabled, `${label} is greyed: ${row.title}`);
  // Straight across into the submenu, as a hand does: through the Arrange row's own height.
  await hover(b.page, row.box.x + 8, row.box.cy);
  await click(b.page, row.box.cx, row.box.cy);
  await until('the menu closed', async () => !(await b.menuShown()));
}

async function boot(page, url) {
  await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: NO_PASTEBOARD }, page.sessionId);
  await navigate(page, url);
  await until('boot', () => js(page, `const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
  await until('editing on and arrange.js mounted', () => js(page, `return m.velm_edit_report().split(' ')[0] === '1' && typeof window.velmMenuExtras === 'function';`), { timeout: 20000 });
  await sleep(300);
}

// ── the run ──────────────────────────────────────────────────────────────────

async function run(pages, servers, boards) {
  const [pageA, pageB, pageC] = pages;
  const a = boardOf(pageA);
  const bTab = boardOf(pageB);
  const cTab = boardOf(pageC);
  const evidence = {};

  await step('boot: two board tabs on one server and a third on another, each editable with arrange.js', async () => {
    await boot(pageA, `${servers.one.base}index.html?board=${boards.arrange}&debug=1&theme=light`);
    await boot(pageB, `${servers.one.base}index.html?board=${boards.other}&debug=1&theme=light`);
    await boot(pageC, `${servers.two.base}index.html?board=${boards.elsewhere}&debug=1&theme=light`);
    await front(pageA);
    const table = await a.ask(`return JSON.parse(m.velm_arrange_menu());`);
    check(table.rows.length === 20 && table.zoom.label === 'Zoom to selection', `menu table ${J(table)}`);
  });

  // Three overlapping stickies, back to front A, B, C, and one away from them.
  const layout = [
    { x: -120, y: 0, w: 160, h: 160, text: 'A' },
    { x: 0, y: 20, w: 160, h: 160, text: 'B' },
    { x: 120, y: 40, w: 160, h: 160, text: 'C' },
  ];
  let A;
  let B;
  let C;
  const reset = async () => {
    await a.clear();
    [A, B, C] = await a.seed(layout);
  };

  await step('menu: the selection\'s menu is the desktop\'s — Arrange ▸ where front/back were, Zoom to selection after the padlock', async () => {
    await reset();
    await a.select([A, B, C]);
    await menuAt(a, 0, 20);
    const top = await a.ask(`return qa('.velm-tools-menu:not(.velm-arrange-sub) > *').filter((n) => !n.classList.contains('velm-arrange-sub'))
      .map((n) => n.classList.contains('velm-tools-sep') ? '—' : n.dataset.row);`);
    evidence.selectionMenu = top;
    check(!top.includes('front') && !top.includes('back'), `front/back still inline: ${J(top)}`);
    const at = top.indexOf('arrange');
    check(at > 0 && top[at - 1] === '—' && top[at - 2] === 'delete', `Arrange is not after Delete's separator: ${J(top)}`);
    const zoom = top.indexOf('zoomToSelection');
    check(zoom > at && top[zoom - 1] === '—' && /^(un)?lock$/.test(top[zoom - 2]), `Zoom to selection is not after the padlock: ${J(top)}`);
    const rows = await openArrange(a);
    const { COMMANDS } = await import(pathToFileURL(path.join(args.dist, 'commands-table.js')).href);
    const labels = rows.map((r) => (r === 'sep' ? '—' : r.label));
    const native = ['BringToFront', 'BringForward', 'SendBackward', 'SendToBack', null, 'Group', 'Ungroup', null, 'Lock', 'Unlock', null,
      'AlignLeft', 'AlignCenterHorizontal', 'AlignRight', 'AlignTop', 'AlignMiddleVertical', 'AlignBottom', null,
      'DistributeHorizontally', 'DistributeVertically']
      .map((id) => (id ? COMMANDS.find((c) => c.id === id).label : '—'));
    evidence.arrangeSubmenu = labels;
    check(J(labels) === J(native), `Arrange ▸ is ${J(labels)}, the desktop's is ${J(native)}`);
    const keys = Object.fromEntries(rows.filter((r) => r !== 'sep' && r.key).map((r) => [r.id, r.key]));
    const mac = process.platform === 'darwin';
    const wanted = mac
      ? { bring_to_front: '⇧⌘]', bring_forward: '⌘]', send_backward: '⌘[', send_to_back: '⇧⌘[', group: '⌘G', ungroup: '⇧⌘U', lock: '⇧⌘L', unlock: '⌥⌘L' }
      : null;
    if (wanted) check(J(keys) === J(wanted), `chords printed ${J(keys)}`);
    // Three unlocked items selected: everything runs but Ungroup (no group) and Unlock (nothing locked).
    const greyed = Object.fromEntries(rows.filter((r) => r !== 'sep' && r.disabled).map((r) => [r.id, r.title]));
    check(J(Object.keys(greyed).sort()) === J(['ungroup', 'unlock']), `greyed ${J(greyed)}`);
    const ctx = await a.context();
    check(greyed.ungroup === ctx.available.ungroup && greyed.unlock === ctx.available.unlock, `reasons ${J(greyed)} vs ${J(ctx.available)}`);
    await screenshot(pageA, 'arrange-submenu');
    // The submenu opens to the right of the menu, its first row level with Arrange.
    // On screen whole, to the right of the menu, its first row level with Arrange unless the
    // window's bottom edge holds it up. Measured once the menu's opening animation is over.
    await sleep(250);
    const geometry = await a.ask(`const menu = box(q('.velm-tools-menu:not(.velm-arrange-sub)')), row = box(q('[data-row="arrange"]')),
      sub = box(q('.velm-arrange-sub')), first = box(q('.velm-arrange-sub .velm-tools-row'));
      return { menu, row, sub, first, height: innerHeight };`);
    check(geometry.first.x >= geometry.menu.right - 6, `submenu not right of the menu: ${J(geometry)}`);
    check(geometry.sub.y >= 7.5 && geometry.sub.bottom <= geometry.height - 7.5, `submenu off screen: ${J(geometry)}`);
    check(near(geometry.first.cy, geometry.row.cy, 1.5) || near(geometry.sub.bottom, geometry.height - 8, 1.5), `submenu placed at ${J(geometry)}`);
    // ArrowLeft back to Arrange, Escape closes the lot.
    await a.ask(`q('.velm-arrange-sub .velm-tools-row:not([disabled])').focus(); return true;`);
    await key(pageA, 'ArrowLeft');
    check(!(await a.subShown()) && (await a.ask(`return document.activeElement === q('[data-row="arrange"]');`)), 'ArrowLeft did not return to Arrange');
    await key(pageA, 'ArrowRight');
    check(await a.subShown(), 'ArrowRight did not open Arrange');
    await key(pageA, 'Escape');
    await until('the menu closed', async () => !(await a.menuShown()));
  });

  await step('menu: one item greys Group, the alignments and the distributions with the desktop\'s reasons', async () => {
    await reset();
    await a.select([A]);
    await menuAt(a, -170, -50);
    const rows = (await openArrange(a)).filter((r) => r !== 'sep');
    const greyed = Object.fromEntries(rows.filter((r) => r.disabled).map((r) => [r.id, r.title]));
    const { COMMANDS } = await import(pathToFileURL(path.join(args.dist, 'commands-table.js')).href);
    const gate = (id, token) => COMMANDS.find((c) => c.id === id).gates.find(([t]) => t === token)[1];
    check(greyed.group === gate('Group', 'selected:2'), `Group: ${greyed.group}`);
    check(greyed.align_left === gate('AlignLeft', 'selected:2'), `Align left: ${greyed.align_left}`);
    check(greyed.distribute_horizontally === gate('DistributeHorizontally', 'selected:3'), `Distribute: ${greyed.distribute_horizontally}`);
    check(!greyed.bring_forward && !greyed.bring_to_front, 'reordering one item is greyed');
    await key(pageA, 'Escape');
  });

  /**
   * The board for comparing before and after an undo or a redo: every row, ids included. An
   * item keeps its id through both (`vellum_doc` `identity`), so the group an undone Ungroup
   * brings back is the same group under the same id — not one in the same place under another.
   */
  const comparable = (shape) => J(shape);

  /** Runs `act`, then checks one ⌘Z takes it all back and ⇧⌘Z puts it all back. */
  const oneStep = async (what, act, verify) => {
    const before = await a.shape();
    await act();
    const after = await until(`${what} to land`, async () => {
      const now = await a.shape();
      return J(now) !== J(before) ? now : false;
    }, { timeout: 4000 });
    await verify();
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 'z', COMMAND);
    await until(`${what} undone in one step`, async () => comparable(await a.shape()) === comparable(before), { timeout: 4000 });
    await key(pageA, 'z', COMMAND | MOD.shift);
    await until(`${what} redone in one step`, async () => comparable(await a.shape()) === comparable(after), { timeout: 4000 });
    return after;
  };

  await step('Bring forward (Arrange ▸): one step past the item above it, one undo step', async () => {
    await reset();
    await a.select([A]);
    await oneStep('bring forward', () => fromArrange(a, [-170, -50], 'Bring forward'), async () => {
      check(J(await a.order()) === J([B, A, C]), `order ${J(await a.order())}`);
    });
  });

  await step('Send backward (⌘[): one step down, one undo step — and the browser\'s Back is not taken', async () => {
    await reset();
    await a.select([C]);
    const where = await a.ask(`return location.href;`);
    await oneStep('send backward', () => key(pageA, '[', COMMAND), async () => {
      check(J(await a.order()) === J([A, C, B]), `order ${J(await a.order())}`);
    });
    check((await a.ask(`return location.href;`)) === where, 'the page navigated');
  });

  await step('Bring forward (⌘]) and Bring to front / Send to back (Arrange ▸)', async () => {
    await reset();
    await a.select([A]);
    await key(pageA, ']', COMMAND);
    await until('A forward', async () => J(await a.order()) === J([B, A, C]));
    await a.select([A]);
    await fromArrange(a, [-170, -50], 'Bring to front');
    await until('A at the front', async () => J(await a.order()) === J([B, C, A]));
    await a.select([A]);
    await fromArrange(a, [-170, -50], 'Send to back');
    await until('A at the back', async () => J(await a.order()) === J([A, B, C]));
    // A locked item is not moved, as on the desktop; with only it selected the toast says why.
    await a.select([C]);
    await a.ask(`m.style_selection(JSON.stringify({ locked: true })); return true;`);
    await a.select([C]);
    const answer = await a.ask(`return JSON.parse(m.velm_arrange('send_backward'));`);
    const ctx = await a.context();
    check(answer.ok === false && answer.disabled === ctx.available.send_backward && Boolean(answer.disabled), `all locked: ${J(answer)}`);
    check(J(await a.order()) === J([A, B, C]), 'a locked item moved');
  });

  await step('Group (⌘G): a group around the two, selected, its box their union — one undo step', async () => {
    await reset();
    await a.select([A, C]);
    await oneStep('group', () => key(pageA, 'g', COMMAND), async () => {
      const items = await a.items();
      const group = items.find((item) => item.kind === 'group');
      check(group, `no group: ${J(items)}`);
      const byId = new Map(items.map((item) => [item.id, item]));
      check(byId.get(A).parent === group.id && byId.get(C).parent === group.id && byId.get(B).parent === null, `parents ${J(items)}`);
      check(J(await a.selected()) === J([group.id]), `selected ${J(await a.selected())}`);
      // A: -200..-40 × -80..80; C: 40..200 × -40..120.
      check(near(group.x, 0) && near(group.y, 20) && near(group.w, 400) && near(group.h, 200), `group box ${J(group)}`);
    });
    evidence.group = 'ok';
  });

  await step('Group moves its members with it (a real drag on its empty box), one undo step', async () => {
    await a.clear();
    const [left, right] = await a.seed([{ x: -260, y: 0, w: 140, h: 140, text: 'L' }, { x: 260, y: 0, w: 140, h: 140, text: 'R' }]);
    await a.select([left, right]);
    await key(pageA, 'g', COMMAND);
    const group = await until('the group', async () => (await a.items()).find((item) => item.kind === 'group'));
    const zoom = (await a.camera()).zoom;
    const from = await a.toScreen(0, 0);
    await oneStep('group move', () => drag(pageA, from, [from[0] + 100, from[1] + 60]), async () => {
      const now = await a.byId();
      const dx = 100 / zoom;
      const dy = 60 / zoom;
      for (const [id, x] of [[left, -260], [right, 260], [group.id, 0]]) {
        check(near(now.get(id).x, x + dx, 1.5) && near(now.get(id).y, dy, 1.5), `${id} at ${now.get(id).x}, ${now.get(id).y}; wanted ${x + dx}, ${dy}`);
      }
    });
  });

  await step('Group resizes like the desktop: the box grows from its grip, its members stay as they are', async () => {
    const items = await a.items();
    const group = items.find((item) => item.kind === 'group');
    const members = items.filter((item) => item.parent === group.id);
    await a.select([group.id]);
    const grip = await until('the corner grip', async () => {
      const points = await a.ask(`return m.velm_handle_points();`);
      const found = points.split(' ').find((p) => p.startsWith('BottomRight:'));
      return found ? found.split(':').slice(1).map(Number) : false;
    });
    await oneStep('group resize', () => drag(pageA, grip, [grip[0] + 80, grip[1] + 40]), async () => {
      const now = await a.byId();
      const after = now.get(group.id);
      check(after.w > group.w + 40 && after.h > group.h + 20, `group ${J(group)} → ${J(after)}`);
      for (const member of members) {
        const still = now.get(member.id);
        check(near(still.x, member.x) && near(still.w, member.w), `a member changed: ${J(member)} → ${J(still)}`);
      }
    });
  });

  await step('Ungroup (⇧⌘U): the members are freed and selected, the group gone — one undo step', async () => {
    const items = await a.items();
    const group = items.find((item) => item.kind === 'group');
    const members = items.filter((item) => item.parent === group.id).map((item) => item.id);
    await a.select([group.id]);
    await oneStep('ungroup', () => key(pageA, 'u', COMMAND | MOD.shift), async () => {
      const now = await a.items();
      check(!now.some((item) => item.kind === 'group'), 'the group is still there');
      check(now.every((item) => item.parent === null), `parents ${J(now)}`);
      check(J((await a.selected()).sort()) === J(members.slice().sort()), `selected ${J(await a.selected())}`);
    });
    // And from the menu, on the group put back by the redo above being undone.
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 'z', COMMAND);
    const back = await until('the group back', async () => (await a.items()).find((item) => item.kind === 'group'));
    await a.select([back.id]);
    await fromArrange(a, [0, 0], 'Ungroup');
    await until('ungrouped from the menu', async () => !(await a.items()).some((item) => item.kind === 'group'));
  });

  // Align: three items of different sizes, every edge from the menu.
  const spread = [
    { x: -200, y: -60, w: 100, h: 80, text: 'P' },
    { x: 30, y: 90, w: 160, h: 60, text: 'Q' },
    { x: 220, y: 10, w: 120, h: 140, text: 'R' },
  ];
  const union = (items) => {
    const left = Math.min(...items.map((i) => i.x - i.w / 2));
    const right = Math.max(...items.map((i) => i.x + i.w / 2));
    const top = Math.min(...items.map((i) => i.y - i.h / 2));
    const bottom = Math.max(...items.map((i) => i.y + i.h / 2));
    return { left, right, top, bottom, cx: (left + right) / 2, cy: (top + bottom) / 2 };
  };
  const edges = [
    ['Align left', (i, u) => near(i.x - i.w / 2, u.left)],
    [null, (i, u) => near(i.x, u.cx)],
    ['Align right', (i, u) => near(i.x + i.w / 2, u.right)],
    ['Align top', (i, u) => near(i.y - i.h / 2, u.top)],
    [null, (i, u) => near(i.y, u.cy)],
    ['Align bottom', (i, u) => near(i.y + i.h / 2, u.bottom)],
  ];
  const alignIds = ['align_left', 'align_centre', 'align_right', 'align_top', 'align_middle', 'align_bottom'];
  for (let index = 0; index < edges.length; index++) {
    const id = alignIds[index];
    await step(`${id} (Arrange ▸): every edge lands on the selection's box, one undo step`, async () => {
      await a.clear();
      const ids = await a.seed(spread);
      const table = await a.ask(`return JSON.parse(m.velm_arrange_menu()).rows.filter(Boolean);`);
      const label = table.find((row) => row.id === id).label;
      const before = (await a.items());
      const u = union(before);
      await a.select(ids);
      await oneStep(id, () => fromArrange(a, [30, 90], label), async () => {
        const now = await a.items();
        for (const item of now) check(edges[index][1](item, u), `${label}: ${J(item)} against ${J(u)}`);
        // The other axis is untouched.
        for (const item of now) {
          const was = before.find((b) => b.id === item.id);
          check(index < 3 ? near(item.y, was.y) : near(item.x, was.x), `${label} moved the other axis: ${J(was)} → ${J(item)}`);
        }
      });
    });
  }

  await step('Align with a locked item: it holds the box and is not moved; all locked is refused with the reason', async () => {
    await a.clear();
    const ids = await a.seed(spread);
    await a.select([ids[2]]);
    await a.ask(`m.style_selection(JSON.stringify({ locked: true })); return true;`);
    const before = await a.items();
    const u = union(before);
    await a.select(ids);
    await fromArrange(a, [30, 90], 'Align left');
    const now = await until('aligned', async () => {
      const items = await a.items();
      // P's left edge is already the box's; Q is the one that moves.
      return items.find((i) => i.id === ids[1]).x !== before.find((i) => i.id === ids[1]).x ? items : false;
    });
    const locked = now.find((i) => i.id === ids[2]);
    check(near(locked.x, 220) && near(locked.y, 10), `the locked item moved: ${J(locked)}`);
    for (const id of ids.slice(0, 2)) {
      const item = now.find((i) => i.id === id);
      check(near(item.x - item.w / 2, u.left), `${J(item)} not on ${u.left}`);
    }
    // Two locked: greyed with the desktop's own reason, and nothing written. A locked item is
    // not picked by a press (the desktop's rule), so a right-click on one is the canvas's menu;
    // the palette — the desktop's menu bar here — shows the row greyed with the reason.
    await a.select([ids[0]]);
    await a.ask(`m.style_selection(JSON.stringify({ locked: true })); return true;`);
    await a.select([ids[0], ids[2]]);
    const shape = await a.shape();
    const { COMMANDS } = await import(pathToFileURL(path.join(args.dist, 'commands-table.js')).href);
    const reason = COMMANDS.find((c) => c.id === 'AlignLeft').gates.find(([t]) => t === 'unlocked')[1];
    check((await a.context()).available.align_left === reason, `context: ${J((await a.context()).available.align_left)}`);
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 'k', COMMAND);
    await until('the palette', () => a.ask(`return shown(q('dialog.velm-palette[open]'));`));
    await typeText(pageA, 'align left');
    const row = await until('the Align left row', () => a.ask(`const r = qa('.velm-palette-row').find((n) => q('.velm-palette-name', n).textContent === 'Align left');
      return r ? { disabled: r.getAttribute('aria-disabled'), why: (q('.velm-palette-why', r) || {}).textContent || '' } : null;`));
    check(row.disabled === 'true' && row.why === reason, `the palette's Align left on all-locked: ${J(row)}`);
    await key(pageA, 'Escape');
    await until('the palette closed', () => a.ask(`return !q('dialog.velm-palette[open]');`));
    // Run anyway, as a chord for a greyed row would be: refused with the reason, nothing moved.
    const answer = await a.ask(`return JSON.parse(m.velm_arrange('align_left'));`);
    check(answer.ok === false && answer.disabled === reason, `ran on all-locked: ${J(answer)}`);
    check(J(await a.shape()) === J(shape), 'something moved');
  });

  const uneven = [
    { x: -300, y: -200, w: 80, h: 80, text: 'W' },
    { x: -220, y: 150, w: 120, h: 60, text: 'X' },
    { x: 40, y: -20, w: 60, h: 100, text: 'Y' },
    { x: 300, y: 220, w: 100, h: 100, text: 'Z' },
  ];
  for (const [label, horizontal] of [['Distribute horizontally', true], ['Distribute vertically', false]]) {
    await step(`${label} (Arrange ▸): equal gaps, the outer two stay — one undo step`, async () => {
      await a.clear();
      const ids = await a.seed(uneven);
      const before = await a.items();
      await a.select(ids);
      await oneStep(label, () => fromArrange(a, [40, -20], label), async () => {
        const now = (await a.items()).slice().sort((p, q) => (horizontal ? p.x - q.x : p.y - q.y));
        const lo = (i) => (horizontal ? i.x - i.w / 2 : i.y - i.h / 2);
        const hi = (i) => (horizontal ? i.x + i.w / 2 : i.y + i.h / 2);
        const gaps = now.slice(1).map((item, n) => lo(item) - hi(now[n]));
        check(gaps.every((gap) => near(gap, gaps[0], 0.05)), `gaps ${J(gaps)}`);
        const first = before.slice().sort((p, q) => (horizontal ? p.x - q.x : p.y - q.y));
        check(near(lo(now[0]), lo(first[0])) && near(hi(now[3]), hi(first[3])), 'an outer item moved');
        for (const item of now) {
          const was = before.find((b) => b.id === item.id);
          check(horizontal ? near(item.y, was.y) : near(item.x, was.x), `the other axis moved: ${J(was)} → ${J(item)}`);
        }
      });
    });
  }

  await step('Zoom to selection: ⇧⌘2, the menu row and the zoom menu frame the selection; greyed with nothing selected', async () => {
    await a.clear();
    const [far] = await a.seed([{ x: 2400, y: -1600, w: 120, h: 90, text: 'far' }, { x: 0, y: 0, w: 200, h: 200, text: 'near' }]);
    const fitted = async (label) => {
      const camera = await until(`${label}: the camera on the item`, async () => {
        const now = await a.camera();
        return near(now.x, 2400, 0.5) && near(now.y, -1600, 0.5) ? now : false;
      }, { timeout: 4000 });
      // Framed: the item fills most of the canvas on one axis.
      const canvas = await a.ask(`return box(q('#canvas'));`);
      check(120 * camera.zoom > canvas.w * 0.4 || 90 * camera.zoom > canvas.h * 0.4, `${label}: zoom ${camera.zoom} does not frame it`);
    };
    const away = async () => {
      await a.ask(`m.fit_board(); return true;`);
      await until('away from the item', async () => !near((await a.camera()).x, 2400, 1));
    };
    await away();
    await a.select([far]);
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, '2', COMMAND | MOD.shift);
    await fitted('⇧⌘2');

    await away();
    await a.select([far]);
    const [fx, fy] = await a.toScreen(2400, -1600);
    await click(pageA, fx, fy, { button: 'right' });
    await until('the menu', a.menuShown);
    const row = await a.ask(`return box(q('[data-row="zoomToSelection"]'));`);
    check(row, 'no Zoom to selection row');
    await click(pageA, row.cx, row.cy);
    await fitted('the selection menu');

    await away();
    await a.select([far]);
    const readout = await a.ask(`return box(q('.velm-chrome-zoom'));`);
    check(readout, 'no zoom readout');
    await click(pageA, readout.cx, readout.cy);
    const zoomRow = await until('the zoom menu', () => a.ask(`return box(qa('.velm-chrome-menu-row').find((r) => r.textContent.includes('Zoom to selection')));`));
    await click(pageA, zoomRow.cx, zoomRow.cy);
    await fitted('the zoom menu');

    // Nothing selected: the desktop greys it ("Select something first") and ⇧⌘2 does nothing.
    await a.select([]);
    const camera = await a.camera();
    await key(pageA, '2', COMMAND | MOD.shift);
    await sleep(300);
    const still = await a.camera();
    check(near(still.x, camera.x) && near(still.zoom, camera.zoom, 1e-6), 'zoomed with nothing selected');
    await click(pageA, readout.cx, readout.cy);
    const greyed = await until('the zoom menu', () => a.ask(`const r = qa('.velm-chrome-menu-row').find((n) => n.textContent.includes('Zoom to selection'));
      return r ? { disabled: r.disabled, title: r.title } : null;`));
    check(greyed.disabled && greyed.title === 'Select something first', `zoom row with nothing selected: ${J(greyed)}`);
    await key(pageA, 'Escape');
  });

  await step('a chord in a dialog is not the board\'s; with a word half typed, ⌘] is — the word kept', async () => {
    await reset();
    await a.select([A, B]);
    const shape = await a.shape();
    // The Save as dialog has the keyboard: ⌘G there groups nothing.
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 's', COMMAND | MOD.shift);
    await until('the Save as dialog', () => a.ask(`return qa('dialog[open]').length === 1;`));
    await key(pageA, 'g', COMMAND);
    await sleep(200);
    check(J(await a.shape()) === J(shape), 'grouped under a dialog');
    await key(pageA, 'Escape');
    await until('the dialog closed', () => a.ask(`return qa('dialog[open]').length === 0;`));
    check(J(await a.shape()) === J(shape), 'Save as dialog cancelled still did something');

    // A word half typed into A, then ⌘]: the caret's field has the key, the caret does not
    // claim it, so the board does — the word is settled (kept) and A goes forward.
    await a.select([]);
    const [x, y] = await a.toScreen(-170, -50);
    await click(pageA, x, y);
    await click(pageA, x, y, { count: 2 });
    await until('the caret on A', () => a.ask(`return m.velm_caret_open() === true;`));
    await key(pageA, 'x');
    await key(pageA, ']', COMMAND);
    await until('A forward', async () => J(await a.order()) === J([B, A, C]));
    check(!(await a.ask(`return m.velm_caret_open() === true;`)), 'the caret is still open');
    check(await a.ask(`return document.activeElement === document.body || document.activeElement === q('#canvas');`), 'the caret\'s field kept the keyboard');
    await a.select([A]);
    check((await a.ask(`return m.velm_selection_text();`)).includes('x'), 'the word typed was lost');
  });

  await step('the palette (⌘K) runs the arrange commands with the wasm\'s reasons', async () => {
    await reset();
    const handlers = await a.ask(`const c = await import('/commands.js');
      return ${J(['BringToFront', 'BringForward', 'SendBackward', 'SendToBack', 'Group', 'Ungroup', 'AlignLeft', 'AlignCenterHorizontal', 'AlignRight', 'AlignTop', 'AlignMiddleVertical', 'AlignBottom', 'DistributeHorizontally', 'DistributeVertically', 'ZoomToSelection', 'SaveAs'])}
        .filter((id) => !c.commandHandler(id));`);
    check(handlers.length === 0, `not registered: ${J(handlers)}`);
    await a.select([A, B, C]);
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 'k', COMMAND);
    await until('the palette', () => a.ask(`return shown(q('dialog.velm-palette[open]'));`));
    await typeText(pageA, 'align right');
    await sleep(150);
    const top = await a.ask(`const r = q('.velm-palette-row[aria-selected="true"] .velm-palette-name'); return r ? r.textContent : null;`);
    check(top === 'Align right', `the palette's first row is ${top}`);
    const before = await a.items();
    await key(pageA, 'Enter');
    const u = union(before);
    await until('aligned right from the palette', async () => (await a.items()).every((i) => near(i.x + i.w / 2, u.right)));
  });

  // ── the clipboard between tabs ─────────────────────────────────────────────

  await step('Copy (menu) in one tab, Paste (menu) in another: the items, their words, sizes and layout — one undo step', async () => {
    await reset();
    await bTab.clear();
    await a.select([A, C]);
    const source = await a.items();
    await front(pageA);
    await menuAt(a, -170, -50);
    const copyRow = await a.ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => r.dataset.row === 'copy'));`);
    await click(pageA, copyRow.cx, copyRow.cy);
    const clip = await until('the copy on the clipboard', () => a.ask(`return window.__clipboard.at(-1) || null;`));
    check(clip['application/x-velm-items'] && clip['application/x-velm'] && clip['text/plain'] === 'A\n\nC', `clipboard ${J(Object.keys(clip))} ${J(clip['text/plain'])}`);
    // Tab B holds it without being asked, over the channel.
    await front(pageB);
    await until('tab B holding two items', async () => (await bTab.ask(`return m.velm_clip_report();`)).split(' ')[0] === '2', { timeout: 4000 });
    const [px, py] = await bTab.toScreen(0, 0);
    await click(pageB, px, py, { button: 'right' });
    await until('tab B\'s menu', bTab.menuShown);
    const paste = await bTab.ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => r.dataset.row === 'paste'));`);
    check(paste, 'no Paste row in tab B');
    await click(pageB, paste.cx, paste.cy);
    const pasted = await until('the pasted items', async () => {
      const items = await bTab.items();
      return items.length === 2 ? items : false;
    }, { timeout: 4000 });
    check(pasted.every((item) => item.selected && item.kind === 'sticky'), `pasted ${J(pasted)}`);
    const s = source.filter((i) => i.id === A || i.id === C);
    check(near(pasted[1].x - pasted[0].x, s[1].x - s[0].x) && near(pasted[1].y - pasted[0].y, s[1].y - s[0].y), 'the layout changed');
    check(pasted.every((item, n) => near(item.w, s[n].w) && near(item.h, s[n].h)), 'the sizes changed');
    const words = await bTab.ask(`return m.velm_selection_text();`);
    check(words === 'A\n\nC', `tab B pasted ${J(words)}`);
    await bTab.ask(`q('#canvas').focus(); return true;`);
    await key(pageB, 'z', COMMAND);
    await until('the paste undone in one step', async () => (await bTab.items()).length === 0);
  });

  await step('⌘C in one tab, ⌘V in another: the system clipboard carries the items, landing under the pointer', async () => {
    await front(pageA);
    await reset();
    await a.select([B]);
    await a.ask(`q('#canvas').focus(); return true;`);
    const clip = await a.ask(`const data = new DataTransfer();
      document.activeElement.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
      const out = {}; for (const t of data.types) out[t] = data.getData(t); return out;`);
    check(clip['application/x-velm-items'], `⌘C put ${J(Object.keys(clip))}`);
    await front(pageB);
    await bTab.clear();
    const [px, py] = await bTab.toScreen(300, 200);
    await hover(pageB, px, py);
    await bTab.ask(`q('#canvas').focus(); const data = new DataTransfer();
      for (const [t, v] of Object.entries(${J(clip)})) data.setData(t, v);
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
      return true;`);
    const pasted = await until('the pasted sticky', async () => {
      const items = await bTab.items();
      return items.length === 1 ? items[0] : false;
    }, { timeout: 4000 });
    check(near(pasted.x, 300, 2) && near(pasted.y, 200, 2), `landed at ${pasted.x}, ${pasted.y}`);
    check((await bTab.ask(`return m.velm_selection_text();`)) === 'B', 'not B');
    evidence.clipboardTypes = Object.keys(clip);
  });

  await step('a group copied in one tab pastes as a group in another, members inside it', async () => {
    await front(pageA);
    await reset();
    await a.select([A, C]);
    await key(pageA, 'g', COMMAND);
    const group = await until('the group', async () => (await a.items()).find((item) => item.kind === 'group'));
    await a.select([group.id]);
    await a.ask(`m.copy_selection(); return true;`);
    // No copy event: the poll sees the copy and the channel carries it.
    await front(pageB);
    await bTab.clear();
    await until('tab B holding the group', async () => (await bTab.ask(`return m.velm_clip_report();`)).split(' ')[0] === '3', { timeout: 4000 });
    await bTab.ask(`m.velm_note_paste_aim(640, 400); return m.paste();`);
    const pasted = await until('the pasted group', async () => {
      const items = await bTab.items();
      return items.length === 3 ? items : false;
    }, { timeout: 4000 });
    const g = pasted.find((item) => item.kind === 'group');
    check(g && pasted.filter((item) => item.parent === g.id).length === 2, `pasted ${J(pasted)}`);
  });

  await step('Cut in one tab takes the items there and pastes them in the other; the latest copy in any tab wins', async () => {
    await front(pageA);
    await reset();
    await a.select([A]);
    await menuAt(a, -170, -50);
    const cutRow = await a.ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => r.dataset.row === 'cut'));`);
    await click(pageA, cutRow.cx, cutRow.cy);
    await until('A cut', async () => !(await a.items()).some((item) => item.id === A));
    await front(pageB);
    await bTab.clear();
    await until('tab B holding A', async () => (await bTab.ask(`return m.velm_clip_report();`)).split(' ')[0] === '1', { timeout: 4000 });
    await bTab.ask(`m.velm_note_paste_aim(640, 400); return m.paste();`);
    await until('A pasted in tab B', async () => (await bTab.ask(`return m.velm_selection_text();`)) === 'A');
    // Now tab B copies; tab A's Paste is tab B's copy.
    await bTab.ask(`m.copy_selection(); return true;`);
    await front(pageA);
    await a.clear();
    await until('tab A holding tab B\'s copy', async () => (await a.ask(`return m.velm_clip_report();`)).split(' ')[0] === '1', { timeout: 4000 });
    await a.ask(`m.velm_note_paste_aim(640, 400); return m.paste();`);
    await until('tab B\'s copy pasted in tab A', async () => (await a.ask(`return m.velm_selection_text();`)) === 'A');
  });

  await step('across two servers (two origins, no channel): ⌘V carries the items on the system clipboard alone', async () => {
    await front(pageA);
    await reset();
    await a.select([B, C]);
    await a.ask(`q('#canvas').focus(); return true;`);
    const clip = await a.ask(`const data = new DataTransfer();
      document.activeElement.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
      const out = {}; for (const t of data.types) out[t] = data.getData(t); return out;`);
    await front(pageC);
    await cTab.clear();
    check((await cTab.ask(`return m.velm_clip_report();`)).split(' ')[0] === '0', 'the other server\'s tab already held a copy');
    await cTab.ask(`q('#canvas').focus(); const data = new DataTransfer();
      for (const [t, v] of Object.entries(${J(clip)})) data.setData(t, v);
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
      return true;`);
    await until('two stickies on the other server', async () => (await cTab.items()).length === 2, { timeout: 4000 });
    check((await cTab.ask(`return m.velm_selection_text();`)) === 'B\n\nC', 'not B and C');
  });

  await step('a forged clipboard is refused whole: its words are pasted instead, nothing held, nothing thrown', async () => {
    await front(pageC);
    await cTab.clear();
    const held = (await cTab.ask(`return m.velm_clip_report();`)).split(' ')[0];
    const forged = J({ v: 1, kind: 'velm-items', source: 'tab:forged', at: Date.now() + 10_000, board: Buffer.from('not a board at all').toString('base64') });
    await cTab.ask(`q('#canvas').focus(); const data = new DataTransfer();
      data.setData('text/plain', 'forged words'); data.setData('application/x-velm-items', ${J(forged)});
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
      return true;`);
    await until('the words pasted', async () => (await cTab.ask(`return m.velm_selection_text();`)) === 'forged words', { timeout: 4000 });
    check((await cTab.items()).length === 1, 'more than the words');
    check((await cTab.ask(`return m.velm_clip_report();`)).split(' ')[0] === held, 'the forged payload was held');
  });

  // ── Save as… ───────────────────────────────────────────────────────────────

  await step('Save as… (Board menu): the desktop\'s dialog; an empty name is refused and nothing is made', async () => {
    await front(pageA);
    await reset();
    const name = await a.ask(`return box(q('.velm-chrome-name'));`);
    check(name, 'no board title');
    await click(pageA, name.cx, name.cy);
    const row = await until('the Board menu', () => a.ask(`const r = qa('.velm-chrome-menu-row').find((n) => n.textContent.includes('Save as…'));
      return r ? { ...box(r), key: (r.querySelector('.velm-chrome-menu-key') || {}).textContent || '', sep: r.previousElementSibling && r.previousElementSibling.className } : null;`));
    if (process.platform === 'darwin') check(row.key === '⇧⌘S', `Save as… prints ${row.key}`);
    check(row.sep === 'velm-chrome-menu-sep', 'Save as… does not open a group');
    await click(pageA, row.cx, row.cy);
    const dialog = await until('the Save as dialog', () => a.ask(`const d = q('dialog[open]'); if (!d) return null;
      return { title: q('.velm-io-title', d).textContent, value: q('input', d).value, placeholder: q('input', d).placeholder,
        buttons: qa('button.velm-io-btn', d).map((b) => b.textContent), focused: document.activeElement === q('input', d) };`));
    check(dialog.title === 'Save as' && dialog.value === 'Arrange' && dialog.placeholder === 'Board name', `dialog ${J(dialog)}`);
    check(J(dialog.buttons) === J(['Cancel', 'Save a copy']) && dialog.focused, `dialog ${J(dialog)}`);
    await screenshot(pageA, 'save-as');
    const count = (await boardsOn(servers.one.base)).length;
    // Emptied with real keys, then Enter: the dialog says why and nothing is made.
    await a.ask(`const f = q('dialog[open] input'); f.focus(); f.select(); return true;`);
    await key(pageA, 'Backspace');
    check((await a.ask(`return q('dialog[open] input').value;`)) === '', 'the field did not empty');
    await key(pageA, 'Enter');
    const said = await until('the error', () => a.ask(`const e = q('dialog[open] .velm-io-error'); return e && e.textContent ? e.textContent : null;`), { timeout: 3000 });
    check(said === 'A board needs a name.', `the dialog said ${J(said)}`);
    await sleep(300);
    check((await boardsOn(servers.one.base)).length === count, 'an empty name made a board');
    check((await a.ask(`return qa('dialog[open]').length;`)) === 1, 'the dialog closed');
  });

  await step('Save as… with a name: flushed, copied, named — the copy opens and the board keeps its name', async () => {
    // Closed, and opened again by its chord.
    await key(pageA, 'Escape');
    await until('the dialog closed', () => a.ask(`return qa('dialog[open]').length === 0;`));
    // An edit made just before, which the copy must have: the copy is taken after a flush.
    await a.ask(`m.velm_arrange_select(${J(J([B]))}); m.transform_selection(JSON.stringify({ position: { x: 555, y: 333 } })); return true;`);
    const original = await a.shape();
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 's', COMMAND | MOD.shift);
    await until('the Save as dialog', () => a.ask(`return qa('dialog[open]').length === 1 && document.activeElement === q('dialog[open] input');`));
    // The field opens with the title selected, so typing replaces it.
    await typeText(pageA, 'Arrange v2');
    await key(pageA, 'Enter');
    await until('the copy open', () => a.ask(`return new URL(location.href).searchParams.get('board') !== ${J(boards.arrange)};`).catch(() => false), { timeout: 15000 });
    // The copy's address is the library's (`?board=` alone, no `debug=1`), so there is no
    // `velmReports`: booted is the camera answering and arrange.js mounted on an editable board.
    await until('the copy booted', () => js(pageA, `const c = m.camera_report();
      return c !== 'none' && c !== 'busy' && typeof window.velmMenuExtras === 'function';`), { timeout: 60000 });
    const copyId = await a.ask(`return new URL(location.href).searchParams.get('board');`);
    const listed = await boardsOn(servers.one.base);
    const mine = listed.find((row) => row.id === boards.arrange);
    const copy = listed.find((row) => row.id === copyId);
    check(mine && mine.title === 'Arrange', `the board was renamed: ${J(mine)}`);
    check(copy && copy.title === 'Arrange v2', `the copy is ${J(copy)}`);
    const copied = await until('the copy\'s items', async () => {
      const shape = await a.shape();
      return shape.length === original.length ? shape : false;
    });
    const moved = copied.find((row) => near(row[3], 555) && near(row[4], 333));
    check(moved, 'the edit made just before Save as is not in the copy');
    check(J(copied.map((row) => row.slice(1))) === J(original.map((row) => row.slice(1))), 'the copy differs');
    evidence.saveAs = { original: mine.title, copy: copy.title };
  });

  // ── ids through undo, with another tab editing the same board ──────────────
  //
  // Two tabs on one board, as a person with it open twice, or a person and an agent. Loro's
  // undo of the first edit a tab makes after taking another tab's in re-creates every item
  // (`vellum_doc` `identity_tests::loro_rebuilds_the_whole_tree_when_undoing_the_first_edit_after_an_import`);
  // the board keeps every id, so the undo is exact and the selection holds.

  await step('⌘Z after another tab\'s edit: every id, the selection and the other tab\'s board stay the same', async () => {
    await boot(pageA, `${servers.one.base}index.html?board=${boards.other}&debug=1&theme=light`);
    await boot(pageB, `${servers.one.base}index.html?board=${boards.other}&debug=1&theme=light`);
    await front(pageA);
    await a.clear();
    const [X, Y] = await a.seed([
      { x: -200, y: 0, w: 160, h: 160, text: 'X' },
      { x: 200, y: 0, w: 160, h: 160, text: 'Y' },
    ]);
    const has = (tab, ids) => async () => {
      const now = (await tab.items()).map((item) => item.id);
      return ids.every((id) => now.includes(id));
    };
    await until('the other tab has X and Y', has(bTab, [X, Y]), { timeout: 15000 });
    await front(pageB);
    const [Z] = await bTab.seed([{ x: 0, y: 300, w: 160, h: 160, text: 'Z' }]);
    await front(pageA);
    await until('this tab has Z', has(a, [Z]), { timeout: 15000 });
    const before = await a.shape();

    // A move, this tab's first edit since Z came in, and its undo.
    await a.select([X]);
    const said = await a.ask(`return m.transform_selection(JSON.stringify({ position: { x: -260, y: 40 } }));`);
    check(!said, `the move: ${said}`);
    await until('the move to land', async () => J(await a.shape()) !== J(before), { timeout: 4000 });
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 'z', COMMAND);
    await until('the move undone, every item under its id', async () => J(await a.shape()) === J(before), { timeout: 4000 });
    check(J(await a.selected()) === J([X]), `the selection after ⌘Z: ${J(await a.selected())}`);
    await until('the other tab to agree', async () => J(await bTab.shape()) === J(before), { timeout: 15000 });

    // A delete and its undo: Y comes back as Y, on both tabs.
    await front(pageB);
    await bTab.seed([{ x: 0, y: -300, w: 160, h: 160, text: 'W' }]);
    await front(pageA);
    const withW = await until('this tab has W', async () => {
      const shape = await a.shape();
      return shape.length === before.length + 1 ? shape : false;
    }, { timeout: 15000 });
    await a.select([Y]);
    await a.ask(`m.velm_delete_selection(); return true;`);
    await until('Y deleted', async () => !(await a.items()).some((item) => item.id === Y), { timeout: 4000 });
    await a.ask(`q('#canvas').focus(); return true;`);
    await key(pageA, 'z', COMMAND);
    await until('Y back under its id', async () => J(await a.shape()) === J(withW), { timeout: 4000 });
    await until('the other tab to agree', async () => J(await bTab.shape()) === J(withW), { timeout: 15000 });
    evidence.undoAcrossTabs = { items: withW.length, ids: 'kept' };
  });

  console.log(`# evidence ${J(evidence)}`);
}

async function main() {
  const one = await startVelmd('data-one');
  const two = await startVelmd('data-two');
  const boards = {
    arrange: await newBoard(one.base, 'Arrange'),
    other: await newBoard(one.base, 'Other'),
    elsewhere: await newBoard(two.base, 'Elsewhere'),
  };
  const chrome = await launchChrome();
  const pages = [];
  try {
    pages.push(await openPage(chrome.cdp, 'tab A'), await openPage(chrome.cdp, 'tab B'), await openPage(chrome.cdp, 'tab C'));
    await run(pages, { one, two }, boards);
  } finally {
    for (const page of pages) {
      for (const line of page.exceptions) console.log(`# ${page.name} exception: ${line}`);
      for (const line of page.console) console.log(`# ${page.name} console: ${line}`);
      if (page.exceptions.length) failed += 1;
    }
    chrome.cdp.close();
    chrome.child.kill();
  }
}

try {
  await main();
} catch (error) {
  failed += 1;
  console.log(`FAIL setting up\n     ${error && error.stack ? error.stack : error}`);
} finally {
  // Every child gone before its folders are: Chrome's helpers write into the profile as they
  // stop, and a folder emptied under them fails the removal.
  const gone = [...children].map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', resolve);
  }));
  for (const child of children) child.kill('SIGKILL');
  await Promise.race([Promise.all(gone), sleep(5000)]);
  if (args.keep) {
    console.log(`# kept: ${temp}`);
    for (const shot of shots) console.log(`# screenshot: ${shot}`);
  } else {
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      console.log(`# could not remove ${temp}: ${error.message}`);
    }
  }
}
console.log(failed ? `# ${passed} passed, ${failed} failed` : `# all ${passed} passed`);
process.exitCode = failed ? 1 : 0;
