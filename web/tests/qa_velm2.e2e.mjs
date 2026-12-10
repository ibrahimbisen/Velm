#!/usr/bin/env node
// QA-VELM2: an independent re-check, in a real browser against a real velmd, of what the other
// workers marked done in `docs/embed/qa-velm.md` — exercised the way a person does it (keys,
// the palette, the menus, ⌘Z / ⇧⌘Z), in two tabs at once on one board, in light and dark —
// and Rule Zero under stress: velmd killed mid-edit and restarted on a new port and token
// while two hosts keep editing, a board file corrupted on disk, and Delete permanently
// removing only what was asked.
//
//   node web/tests/qa_velm2.e2e.mjs [--velmd <path>] [--chrome <path>] [--dist web/dist] [--keep]
//                                   [--only same,stress,purge]
//
// Needs a built bundle (`scripts/build-web.sh`), a built velmd (`cargo build -p velmd`), a
// Chrome with WebGPU (headless works) and `sqlite3` (macOS has one) for the integrity checks.
// Only Node's own modules.
//
// ⚠ It never touches a real Velm folder, nor the computer's clipboard: velmd's data folders and
// Chrome's profile are made under the system's temporary directory and removed at the end.

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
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
]) {
  if (!fs.existsSync(file)) {
    console.error(`qa_velm2.e2e: ${what} is not at ${file}.`);
    process.exit(2);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'velm-qa-velm2-e2e-'));
const children = new Set();
const allPages = [];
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
  allPages.push(page);
  page.contexts = new Map();
  cdp.listeners.add((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.executionContextCreated') {
      const context = message.params.context;
      if (context.auxData && context.auxData.isDefault) page.contexts.set(context.auxData.frameId, context.id);
    } else if (message.method === 'Runtime.executionContextDestroyed') {
      for (const [frame, id] of page.contexts) if (id === message.params.executionContextId) page.contexts.delete(frame);
    } else if (message.method === 'Runtime.executionContextsCleared') {
      page.contexts.clear();
    }
  });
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

// ── QA-VELM2: extra helpers ──────────────────────────────────────────────────

const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const exists = (file) => fs.existsSync(file);

/** `PRAGMA integrity_check` on a copy (the board, its -wal and -shm), so velmd's file is never opened twice. */
function integrity(file) {
  const dir = fs.mkdtempSync(path.join(temp, 'integrity-'));
  const copy = path.join(dir, path.basename(file));
  for (const suffix of ['', '-wal', '-shm']) if (exists(file + suffix)) fs.copyFileSync(file + suffix, copy + suffix);
  return execFileSync('sqlite3', [copy, 'PRAGMA integrity_check;'], { encoding: 'utf8' }).trim();
}

/** The geometry of a board, ids dropped: what an undo must put back even if ids change. */
const geometry = (items) => items
  .filter((item) => item.kind !== 'group')
  .map(({ x, y, w, h }) => [Math.round(x), Math.round(y), Math.round(w), Math.round(h)])
  .sort((p, q) => p[0] - q[0] || p[1] - q[1]);

/** WCAG 2 contrast of the first visible `selector` against the first opaque background above it. */
const CONTRAST = (selector) => `
  const parse = (c) => {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillStyle = c; const s = ctx.fillStyle;
    if (s.startsWith('#')) return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16), 1];
    const p = s.match(/[\\d.]+/g).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const node = qa(${J(selector)}).find(shown);
  if (!node) return null;
  const fg = parse(getComputedStyle(node).color);
  let bg = null;
  for (let n = node; n; n = n.parentElement) {
    const c = parse(getComputedStyle(n).backgroundColor);
    if (c[3] >= 0.95) { bg = c; break; }
  }
  if (!bg) bg = document.documentElement.dataset.velmTheme === 'dark' ? [26, 26, 26, 1] : [255, 255, 255, 1];
  const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
  return { ratio: (hi + 0.05) / (lo + 0.05), fg, bg, text: node.textContent.trim().slice(0, 40) };`;

async function viaPalette(page, words) {
  await key(page, 'k', COMMAND);
  await until('the palette', () => js(page, `return shown(q('dialog.velm-palette'));`), { timeout: 5000 });
  await typeText(page, words);
  await sleep(80);
  const top = await js(page, `const row = q('.velm-palette-row[aria-selected="true"]'); return row ? row.dataset.command : null;`);
  await key(page, 'Enter');
  await until('the palette to close', () => js(page, `return !q('dialog.velm-palette');`), { timeout: 5000 });
  return top;
}

/** A library answer's folders as the tab writes them: a folder's boards are the boards whose `space` names it. */
const spacesOf = (library) => library.spaces.map((space) => ({
  name: space.name,
  boards: library.boards.filter((board) => board.space === space.name).map((board) => `${board.id}.vellum`),
  pinned: Boolean(space.pinned),
}));

const itemsOn = async (base, id, headers = {}) => {
  const response = await fetch(`${base}api/v1/boards`, { headers, cache: 'no-store' });
  check(response.ok, `listing boards: ${response.status}`);
  const row = (await response.json()).find((board) => board.id === id);
  return row ? row.items : null;
};

// ── same: two tabs on one board, light and dark ──────────────────────────────

async function sameBoard(chrome) {
  const one = await startVelmd('data-same');
  const id = await newBoard(one.base, 'Same');
  const pA = await openPage(chrome.cdp, 'same A (light)');
  const pB = await openPage(chrome.cdp, 'same B (dark)');
  const a = boardOf(pA);
  const b = boardOf(pB);
  const settle = async (what) => {
    // Both tabs and velmd agree on the board's geometry.
    await until(`${what}: the two tabs agree`, async () => J(geometry(await a.items())) === J(geometry(await b.items())), { timeout: 20000 });
    const count = (await a.items()).length;
    await until(`${what}: velmd holds ${count}`, async () => (await itemsOn(one.base, id)) === count, { timeout: 20000 });
  };

  await step('same: two tabs boot on one board, A light and B dark, both editable', async () => {
    await boot(pA, `${one.base}index.html?board=${id}&debug=1&theme=light`);
    await boot(pB, `${one.base}index.html?board=${id}&debug=1&theme=dark`);
    const themes = [await a.ask(`return document.documentElement.dataset.velmTheme;`), await b.ask(`return document.documentElement.dataset.velmTheme;`)];
    check(J(themes) === J(['light', 'dark']), `themes ${J(themes)}`);
  });

  let ids = [];
  await step('same: three stickies made in A reach B and velmd', async () => {
    await front(pA);
    ids = await a.seed([
      { x: -220, y: 0, w: 120, h: 120, text: 'one' },
      { x: 0, y: 70, w: 160, h: 100, text: 'two' },
      { x: 230, y: -40, w: 100, h: 180, text: 'three' },
    ]);
    await settle('seeded');
    const bIds = (await b.items()).map((item) => item.id).sort();
    check(J(bIds) === J([...ids].sort()), `B's ids ${J(bIds)} are not A's ${J(ids)}`);
  });

  await step('same: Align top from the palette (⌘K, words, Enter); ⌘Z puts it back in one step, ⇧⌘Z again; B follows each', async () => {
    const before = geometry(await a.items());
    await a.select(ids);
    const ran = await viaPalette(pA, 'align top');
    check(ran === 'AlignTop', `the palette's top row was ${ran}`);
    await until('aligned in A', async () => new Set((await a.items()).map((item) => Math.round(item.y - item.h / 2))).size === 1);
    const aligned = geometry(await a.items());
    await settle('aligned');
    await key(pA, 'z', COMMAND);
    await until('undone in A', async () => J(geometry(await a.items())) === J(before));
    await settle('undone');
    await key(pA, 'z', COMMAND | MOD.shift);
    await until('redone in A', async () => J(geometry(await a.items())) === J(aligned));
    await settle('redone');
    // And back, for the next step.
    await key(pA, 'z', COMMAND);
    await until('undone again', async () => J(geometry(await a.items())) === J(before));
    await settle('undone again');
  });

  await step('same: ⌘G groups, ⌘Z ungroups it, ⇧⌘Z groups again, ⇧⌘U ungroups; the members never move; B follows', async () => {
    const before = geometry(await a.items());
    await a.select(ids);
    await key(pA, 'g', COMMAND);
    const grouped = await until('a group in A', async () => {
      const all = await a.items();
      const group = all.find((item) => item.kind === 'group');
      return group && all.filter((item) => item.parent === group.id).length === 3 ? group : false;
    });
    await until('the group in B', async () => (await b.items()).some((item) => item.kind === 'group' && item.id === grouped.id), { timeout: 20000 });
    check(J(geometry(await a.items())) === J(before), 'grouping moved the members');
    await key(pA, 'z', COMMAND);
    await until('no group in A', async () => !(await a.items()).some((item) => item.kind === 'group'));
    await until('no group in B', async () => !(await b.items()).some((item) => item.kind === 'group'), { timeout: 20000 });
    check(J(geometry(await a.items())) === J(before), 'undoing the group moved the members');
    await key(pA, 'z', COMMAND | MOD.shift);
    await until('the group back in A', async () => (await a.items()).some((item) => item.kind === 'group'));
    await until('the group back in B', async () => (await b.items()).some((item) => item.kind === 'group'), { timeout: 20000 });
    const group = (await a.items()).find((item) => item.kind === 'group');
    await a.select([group.id]);
    await key(pA, 'u', COMMAND | MOD.shift);
    await until('ungrouped in A', async () => !(await a.items()).some((item) => item.kind === 'group'));
    await settle('ungrouped');
    check(J(geometry(await a.items())) === J(before), 'the round trip moved the members');
    ids = (await a.items()).map((item) => item.id);
  });

  await step('same: ⌘] and ⌘[ change the paint order by one, each undone by one ⌘Z', async () => {
    const order = await a.order();
    await a.select([order[0]]);
    await key(pA, ']', COMMAND);
    await until('forward one', async () => (await a.order()).indexOf(order[0]) === 1);
    await until('B sees the order', async () => J(await b.order()) === J(await a.order()), { timeout: 20000 });
    await key(pA, 'z', COMMAND);
    await until('back', async () => J(await a.order()) === J(order));
    await a.select([order[2]]);
    await key(pA, '[', COMMAND);
    await until('backward one', async () => (await a.order()).indexOf(order[2]) === 1);
    await key(pA, 'z', COMMAND);
    await until('back again', async () => J(await a.order()) === J(order));
    await until('B back', async () => J(await b.order()) === J(order), { timeout: 20000 });
  });

  await step('same: ⌘Z in one tab undoes only that tab\'s own edit, never the other tab\'s', async () => {
    const [first, , third] = (await a.items()).map((item) => item.id);
    const start = await a.byId();
    await a.select([first]);
    await a.ask(`return m.transform_selection(JSON.stringify({ position: { x: ${start.get(first).x + 300}, y: ${start.get(first).y} } }));`);
    await until('B sees A\'s move', async () => Math.round((await b.byId()).get(first).x) === Math.round(start.get(first).x + 300), { timeout: 20000 });
    await front(pB);
    await b.select([third]);
    await b.ask(`return m.transform_selection(JSON.stringify({ position: { x: ${start.get(third).x}, y: ${start.get(third).y + 250} } }));`);
    await until('A sees B\'s move', async () => Math.round((await a.byId()).get(third).y) === Math.round(start.get(third).y + 250), { timeout: 20000 });
    await front(pA);
    await key(pA, 'z', COMMAND);
    await until('A\'s move undone in A', async () => Math.round((await a.byId()).get(first).x) === Math.round(start.get(first).x));
    await until('…and in B', async () => Math.round((await b.byId()).get(first).x) === Math.round(start.get(first).x), { timeout: 20000 });
    const now = await a.byId();
    check(Math.round(now.get(third).y) === Math.round(start.get(third).y + 250), `A's ⌘Z took back B's move: ${now.get(third).y}`);
    // B's own undo takes back B's move.
    await front(pB);
    await key(pB, 'z', COMMAND);
    await until('B\'s move undone everywhere', async () => Math.round((await a.byId()).get(third).y) === Math.round(start.get(third).y), { timeout: 20000 });
    await settle('both undone');
    await front(pA);
  });

  await step('same: both tabs edit at the same moment (A aligns left, B distributes); they converge, velmd agrees', async () => {
    const all = (await a.items()).map((item) => item.id);
    await a.select(all);
    await b.select(all);
    await Promise.all([
      a.ask(`return m.velm_arrange('align_left');`),
      b.ask(`return m.velm_arrange('distribute_vertically');`),
    ]);
    await settle('concurrent');
    const shape = await a.shape();
    check(shape.length === 3, `${shape.length} items after the concurrent edit`);
  });

  for (const [page, b2, theme] of [[pA, a, 'light'], [pB, b, 'dark']]) {
    await step(`same: ${theme}: the palette, the shortcut sheet and About read at 4.5:1 or better`, async () => {
      await front(page);
      await key(page, 'k', COMMAND);
      await until('the palette', () => b2.ask(`return shown(q('dialog.velm-palette'));`));
      const rows = await b2.ask(CONTRAST('.velm-palette-row .velm-palette-label, .velm-palette-row'));
      const field = await b2.ask(CONTRAST('.velm-palette-field'));
      await key(page, 'Escape');
      await until('closed', () => b2.ask(`return !q('dialog.velm-palette');`));
      check(rows && rows.ratio >= 4.5, `palette row ${J(rows)}`);
      check(field && field.ratio >= 4.5, `palette field ${J(field)}`);
      await viaPalette(page, 'keyboard shortcuts');
      const sheet = await until('the sheet', () => b2.ask(`const d = qa('dialog[open]').find(shown); return d ? d.className : false;`));
      const words = await b2.ask(CONTRAST('dialog[open] td, dialog[open] li, dialog[open] dd, dialog[open] p, dialog[open] span'));
      await screenshot(page, `shortcuts-${theme}`);
      await key(page, 'Escape');
      await until('the sheet closed', () => b2.ask(`return !qa('dialog[open]').some(shown);`));
      check(words && words.ratio >= 4.5, `shortcut sheet (${sheet}) ${J(words)}`);
      await viaPalette(page, 'about');
      await until('About', () => b2.ask(`return qa('dialog[open]').some(shown);`));
      const about = await b2.ask(CONTRAST('dialog[open] p, dialog[open] div'));
      await key(page, 'Escape');
      await until('About closed', () => b2.ask(`return !qa('dialog[open]').some(shown);`));
      check(about && about.ratio >= 4.5, `About ${J(about)}`);
    });
  }

  await step('same: Set start view here (palette, dark tab) is kept by velmd; Go to start view (palette) returns to it; a reload opens there', async () => {
    await front(pB);
    const cam = () => b.ask(`const [zoom, cx, cy] = m.velm_camera_now().split(' ').map(Number); return { zoom, cx, cy };`);
    const same = (p, q) => Math.abs(p.zoom - q.zoom) <= 1e-3 * q.zoom && Math.abs(p.cx - q.cx) <= 1 && Math.abs(p.cy - q.cy) <= 1;
    await b.ask(`m.fit_board(); m.zoom_by(0.6); return true;`);
    const set = await cam();
    check((await viaPalette(pB, 'set start view')) === 'SetStartView', 'the palette ran something else');
    const kept = await until('velmd keeps it', async () => {
      const answer = await (await fetch(`${one.base}api/v1/boards/${id}/start-view`)).json();
      return answer.camera || false;
    });
    await b.ask(`m.fit_board(); m.zoom_by(2.5); return true;`);
    check(!same(await cam(), set), 'the view did not move');
    check((await viaPalette(pB, 'go to start view')) === 'GoToStartView', 'the palette ran something else');
    await until('back at the start view', async () => same(await cam(), set));
    await boot(pB, `${one.base}index.html?board=${id}&debug=1&theme=dark`);
    const opened = await until('the board open at its start view', async () => {
      const now = await cam();
      return same(now, set) ? now : false;
    });
    console.log(`     kept ${J(kept)}; opened at ${J(opened)}`);
  });

  await step('same: ⌥⌘M in A shows the minimap, velmd keeps it, B follows; ⌥⌘M again hides it in both', async () => {
    await front(pA);
    await key(pA, 'm', COMMAND | MOD.alt);
    await until('A\'s minimap', () => a.ask(`return shown(q('.velm-minimap'));`));
    await until('velmd keeps it', async () => (await (await fetch(`${one.base}api/v1/preferences`)).json()).minimap === true);
    await until('B\'s minimap', () => b.ask(`return shown(q('.velm-minimap'));`), { timeout: 20000 });
    await screenshot(pB, 'minimap-dark');
    await key(pA, 'm', COMMAND | MOD.alt);
    await until('A\'s minimap gone', async () => !(await a.ask(`return shown(q('.velm-minimap'));`)));
    await until('B\'s minimap gone', async () => !(await b.ask(`return shown(q('.velm-minimap'));`)), { timeout: 20000 });
  });

  await step('same: ⇧⌘P in B (dark) with no frame says the desktop\'s sentence and does not present', async () => {
    await front(pB);
    await b.ask(WATCH_SAID);
    await key(pB, 'p', COMMAND | MOD.shift);
    await until('the empty-deck sentence', async () => (await b.ask(`return window.__qaSaid.join(' | ');`)).toLowerCase().includes('frame'));
    check(!(await b.ask(`return document.documentElement.hasAttribute('data-velm-presenting');`)), 'presenting with no frames');
  });

  return one;
}

const WATCH_SAID = `
  if (!window.__qaSaid) {
    window.__qaSaid = [];
    const line = document.getElementById('velm-status');
    new MutationObserver(() => window.__qaSaid.push(line.textContent)).observe(line, { childList: true, characterData: true, subtree: true });
  }
  return true;`;

// ── stress: velmd killed mid-edit, restarted on a new port and token ─────────

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

const HOST_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>qa host</title>
<link rel="icon" href="data:,">
<style>html,body{margin:0;height:100%}iframe{border:0;display:block;width:100%;height:100%}</style>
<iframe id="velm" allow="webgpu; clipboard-read; clipboard-write; fullscreen"></iframe>
<script>
  const config = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  const frame = document.getElementById('velm');
  window.hostLog = [];
  window.hostInit = { apiBase: config.apiBase, token: config.token, theme: config.theme };
  window.hostSend = (type, fields = {}) => frame.contentWindow.postMessage({ ...fields, type, protocol: 1 }, location.origin);
  addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.protocol !== 1) return;
    hostLog.push(data);
    if (data.type === 'velm:hello') hostSend('velm:init', hostInit);
  });
  frame.src = '/velm/boards.html?embed=1&debug=1';
</script>`;

function serveStatic(dist) {
  const root = path.resolve(dist);
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://host.invalid');
    if (url.pathname === '/host.html') {
      response.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' });
      response.end(HOST_PAGE);
      return;
    }
    const file = path.resolve(root, decodeURIComponent(url.pathname.slice('/velm/'.length)) || 'index.html');
    if (!url.pathname.startsWith('/velm/') || !file.startsWith(root + path.sep)) {
      response.writeHead(404);
      response.end();
      return;
    }
    fs.readFile(file, (error, body) => {
      if (error) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      response.end(body);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function startSidecar(dataDir, appOrigin) {
  const token = randomBytes(32).toString('hex');
  const env = { ...process.env, VELMD_TOKEN: token };
  const child = spawn(args.velmd, ['serve', '--sidecar', '--data-dir', dataDir, '--port', '0', '--app-origin', appOrigin], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  child.log = '';
  child.stderr.on('data', (chunk) => {
    child.log += chunk;
  });
  child.on('exit', () => children.delete(child));
  const ready = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`velmd said nothing in 30 s\n${child.log}`)), 30000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (const line of buffer.split('\n')) {
        try {
          const value = JSON.parse(line);
          if (value.velmd === 'ready') {
            clearTimeout(timer);
            resolve(value);
          }
        } catch {
          /* not the ready line */
        }
      }
    });
  });
  const base = `http://127.0.0.1:${ready.port}/`;
  const auth = { authorization: `Bearer ${token}` };
  const api = async (method, route, body, type = 'application/json', extra = {}) => {
    const response = await fetch(new URL(route, base), {
      method,
      headers: { ...auth, ...(body !== undefined ? { 'content-type': type } : {}), ...extra },
      body: body === undefined ? undefined : typeof body === 'string' ? body : J(body),
    });
    const text = await response.text();
    let value = text;
    try {
      value = JSON.parse(text);
    } catch {
      /* text */
    }
    return { status: response.status, value, etag: response.headers.get('etag') };
  };
  return { child, token, base, auth, api, port: ready.port };
}

/** Runs `body` (statements; `return` a JSON value) in a host page, which has no wasm of its own. */
async function hjs(page, body) {
  const answer = await page.cdp.send(
    'Runtime.evaluate',
    { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true, userGesture: true },
    page.sessionId,
  );
  if (answer.exceptionDetails) {
    throw new Error(`in ${page.name}: ${answer.exceptionDetails.exception?.description || answer.exceptionDetails.text}`);
  }
  return answer.result.value;
}

/**
 * Runs `body` in a board tab's own frame (its main world), with `m`, that frame's wasm module:
 * the bundle's CSP refuses `eval`, so the host cannot reach in for it.
 */
async function tabJs(page, id, body) {
  const { frameTree } = await page.cdp.send('Page.getFrameTree', {}, page.sessionId);
  const find = (node) => {
    if (node.frame.url.includes(`board=${encodeURIComponent(id)}`)) return node.frame.id;
    for (const child of node.childFrames || []) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  };
  const frameId = find(frameTree);
  const contextId = frameId ? page.contexts.get(frameId) : undefined;
  if (contextId === undefined) return null;
  const answer = await page.cdp.send(
    'Runtime.evaluate',
    { expression: `(async () => { const m = await import(new URL('vellum_web.js', location.href).href); ${body} })()`, contextId, awaitPromise: true, returnByValue: true, userGesture: true },
    page.sessionId,
  );
  if (answer.exceptionDetails) {
    throw new Error(`in ${page.name}'s tab ${id}: ${answer.exceptionDetails.exception?.description || answer.exceptionDetails.text}`);
  }
  return answer.result.value;
}

/** Runs `body` in a host page with `frameOf(id)`, `tab(id)` (its window), `modOf(id)` and `paste(id, text)`. */
async function host(page, body) {
  return hjs(page, `
    const lib = () => document.getElementById('velm').contentWindow;
    const frameOf = (id) => [...lib().document.querySelectorAll('iframe.velm-tab-frame')].find((f) => new URL(f.src).searchParams.get('board') === id) || null;
    const tab = (id) => { const f = frameOf(id); return f ? f.contentWindow : null; };
    const paste = (id, text) => {
      const w = tab(id);
      const data = new w.DataTransfer();
      data.setData('text/plain', text);
      const event = new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      w.document.dispatchEvent(event);
      return event.defaultPrevented;
    };
    ${body}`);
}

async function stress(chrome) {
  const { server, port } = await serveStatic(args.dist);
  const appOrigin = `http://127.0.0.1:${port}`;
  const dataDir = path.join(temp, 'stress');
  fs.mkdirSync(dataDir);
  let velmd = await startSidecar(dataDir, appOrigin);
  const stressId = (await velmd.api('POST', '/api/v1/boards', 'Stress', 'text/plain')).value.id;
  const secondId = (await velmd.api('POST', '/api/v1/boards', 'Second', 'text/plain')).value.id;
  const p1 = await openPage(chrome.cdp, 'host 1');
  const p2 = await openPage(chrome.cdp, 'host 2');
  const hostUrl = (v) => `${appOrigin}/host.html#${encodeURIComponent(J({ apiBase: v.base, token: v.token, theme: 'dark' }))}`;
  const boardsDir = path.join(dataDir, 'boards');
  const fileOf = (id) => path.join(boardsDir, `${id}.vellum`);
  const tabItems = (page, id) => tabJs(page, id, `const r = JSON.parse(m.velm_arrange_items()); return r.ok ? r.items.length : null;`);
  const tabReady = (page, id) => until(`${page.name}: ${id} ready and editable`, () => tabJs(page, id, `
    if (!window.velmReports) return false;
    const s = window.velmReports.boot(); if (!s || s.state !== 'ready') return false;
    return m.velm_edit_report().split(' ')[0] === '1';`), { timeout: 60000 });
  const reinit = (page, v) => host(page, `hostInit.apiBase = ${J(v.base)}; hostInit.token = ${J(v.token)}; hostSend('velm:init', hostInit); return true;`);
  const flush = async (page, tag) => {
    await host(page, `hostSend('velm:flush', { id: ${J(tag)} }); return true;`);
    return until(`${page.name}: velm:flushed ${tag}`, () => host(page, `return hostLog.find((m) => m.type === 'velm:flushed' && m.id === ${J(tag)}) || false;`), { timeout: 30000 });
  };
  /** Pastes `count` stickies, `every` ms apart, without waiting: answers a promise of how many were taken. */
  const burst = (page, id, prefix, count, every) => host(page, `
    let taken = 0;
    for (let n = 0; n < ${count}; n++) {
      if (paste(${J(id)}, ${J(prefix)} + '-' + n)) taken += 1;
      await new Promise((r) => setTimeout(r, ${every}));
    }
    return taken;`);

  try {
    await step('stress: two hosts open the same board (and host 1 a second one) against a sidecar with a token', async () => {
      for (const page of [p1, p2]) {
        await navigate(page, hostUrl(velmd));
        await until(`${page.name}: library ready`, () => hjs(page, `return hostLog.some((m) => m.type === 'velm:ready' && m.page === 'library');`), { timeout: 30000 });
        await hjs(page, `hostSend('velm:open-board', { id: ${J(stressId)} }); return true;`);
        await tabReady(page, stressId);
      }
      await hjs(p1, `hostSend('velm:open-board', { id: ${J(secondId)} }); return true;`);
      await tabReady(p1, secondId);
      await hjs(p1, `hostSend('velm:open-board', { id: ${J(stressId)} }); return true;`);
      await until('Stress in front again', () => host(p1, `return lib().velmShell.active === ${J(stressId)};`));
    });

    let before = 0;
    await step('stress: velmd is SIGKILLed while both hosts paste; a new velmd on a new port and token takes every edit', async () => {
      // Settled into a value at once, so a failure surfaces at the check rather than as an
      // unhandled rejection while the kill is under way.
      const one = burst(p1, stressId, 'alpha', 60, 25).catch((error) => error);
      const two = burst(p2, stressId, 'bravo', 60, 25).catch((error) => error);
      await sleep(700);
      before = await itemsOn(velmd.base, stressId, velmd.auth);
      velmd.child.kill('SIGKILL');
      const oldPort = velmd.port;
      await new Promise((resolve) => (velmd.child.exitCode !== null || velmd.child.signalCode !== null ? resolve() : velmd.child.once('exit', resolve)));
      const counts = [await one, await two];
      check(counts.every((n) => n === 60), `pastes taken: ${counts.map(String).join(', ')} (of 60 each)`);
      check(integrity(fileOf(stressId)) === 'ok', 'the board is not intact after the kill');
      velmd = await startSidecar(dataDir, appOrigin);
      check(velmd.port !== oldPort, 'the same port');
      await reinit(p1, velmd);
      await reinit(p2, velmd);
      await until('both tabs agree', async () => (await tabItems(p1, stressId)) === 120 && (await tabItems(p2, stressId)) === 120, { timeout: 60000 });
      const f1 = await flush(p1, 'f1');
      const f2 = await flush(p2, 'f2');
      check(f1.unsaved === false && f2.unsaved === false, `flushed ${J([f1, f2])}`);
      const after = await until('velmd holds all 120', async () => {
        const n = await itemsOn(velmd.base, stressId, velmd.auth);
        return n === 120 ? n : false;
      }, { timeout: 30000 });
      console.log(`     ${before} on velmd at the kill, ${after} after the restart; integrity ok`);
    });

    await step('stress: a burst of 300 stickies in one go, velmd SIGKILLed while it lands; nothing lost, the file intact', async () => {
      const big = host(p1, `
        let made = 0;
        for (let n = 0; n < 300; n++) made += paste(${J(stressId)}, 'charlie-' + n) ? 1 : 0;
        return made;`).catch((error) => error);
      await sleep(150);
      velmd.child.kill('SIGKILL');
      await new Promise((resolve) => (velmd.child.exitCode !== null || velmd.child.signalCode !== null ? resolve() : velmd.child.once('exit', resolve)));
      const made = await big;
      check(made === 300, `of 300 pasted: ${made}`);
      const at = integrity(fileOf(stressId));
      check(at === 'ok', `integrity after the second kill: ${at}`);
      velmd = await startSidecar(dataDir, appOrigin);
      await reinit(p1, velmd);
      await reinit(p2, velmd);
      await until('host 2 sees 420', async () => (await tabItems(p2, stressId)) === 420, { timeout: 90000 });
      await flush(p1, 'f3');
      await flush(p2, 'f4');
      await until('velmd holds 420', async () => (await itemsOn(velmd.base, stressId, velmd.auth)) === 420, { timeout: 30000 });
      const hits = await velmd.api('GET', `/api/v1/search?q=charlie&limit=200`);
      check(hits.status === 200, `search ${hits.status}`);
      check(integrity(fileOf(stressId)) === 'ok', 'integrity at the end');
    });

    await step('routes (VB2): export as SVG, PNG and PDF; the font list and a face; refusals; a desktop push merged with a tab\'s filing', async () => {
      const get = async (route, headers = velmd.auth) => {
        const r = await fetch(new URL(route, velmd.base), { headers });
        return { status: r.status, type: r.headers.get('content-type') || '', body: Buffer.from(await r.arrayBuffer()) };
      };
      const svg = await get(`/api/v1/boards/${stressId}/export?format=svg`);
      check(svg.status === 200 && /<svg/.test(svg.body.toString('utf8', 0, 4096)), `svg ${svg.status} ${svg.type}`);
      check(svg.body.toString('utf8').includes('charlie-299') && svg.body.toString('utf8').includes('alpha-59'), 'the SVG lacks the board\'s words');
      const png = await get(`/api/v1/boards/${stressId}/export?format=png&scale=0.25`);
      check(png.status === 200 && png.body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `png ${png.status}`);
      // A PDF is one page a frame, and this board has none: the desktop's refusal, as sidecar.md says.
      const pdf = await get(`/api/v1/boards/${stressId}/export?format=pdf`);
      check(pdf.status === 409 && /no frames/.test(pdf.body.toString('utf8')), `pdf of a board with no frames: ${pdf.status} ${pdf.body.toString('utf8').slice(0, 120)}`);
      const refused = {
        format: (await get(`/api/v1/boards/${stressId}/export?format=gif`)).status,
        scaleHigh: (await get(`/api/v1/boards/${stressId}/export?format=png&scale=9`)).status,
        scaleZero: (await get(`/api/v1/boards/${stressId}/export?format=png&scale=0`)).status,
        frame: (await get(`/api/v1/boards/${stressId}/export?format=svg&frame=nope`)).status,
        board: (await get(`/api/v1/boards/nope/export?format=svg`)).status,
        token: (await get(`/api/v1/boards/${stressId}/export?format=svg`, {})).status,
      };
      console.log(`     export: svg ${svg.body.length} B, png ${png.body.length} B, pdf ${pdf.status} (no frames); refusals ${J(refused)}`);
      check(refused.format === 400 && refused.scaleHigh === 400 && refused.scaleZero === 400 && refused.frame >= 400 && refused.board === 404 && refused.token === 401, `refusals ${J(refused)}`);
      const list = await get(`/api/v1/fonts?chars=${encodeURIComponent('日本語 العربية')}`);
      check(list.status === 200, `font list ${list.status}`);
      const faces = JSON.parse(list.body.toString('utf8')).faces;
      check(faces.length >= 2 && faces.every((f) => /^[0-9a-f]{16}$/.test(f.id)), `faces ${J(faces)}`);
      const face = await get(`/api/v1/fonts/${faces[0].id}`);
      const magic = face.body.subarray(0, 4).toString('latin1');
      check(face.status === 200 && face.type === 'font/sfnt' && ['\0\x01\0\0', 'OTTO', 'true'].includes(magic) && face.body.length === faces[0].bytes, `face ${face.status} ${face.type} ${J(magic)} ${face.body.length}/${faces[0].bytes}`);
      const fontRefusals = {
        token: (await get(`/api/v1/fonts?chars=x`, {})).status,
        noChars: (await get(`/api/v1/fonts`)).status,
        bold: (await get(`/api/v1/fonts?chars=x&bold=2`)).status,
        long: (await get(`/api/v1/fonts?chars=${'%E6%97%A5'.repeat(1400)}`)).status,
        traversal: (await get(`/api/v1/fonts/..%2F..%2F..%2Fetc%2Fpasswd`)).status,
        unknown: (await get(`/api/v1/fonts/ffffffffffffffff`)).status,
      };
      console.log(`     fonts: ${faces.map((f) => f.family).join(', ')}; refusals ${J(fontRefusals)}`);
      check(fontRefusals.token === 401 && fontRefusals.noChars === 400 && fontRefusals.bold === 400 && fontRefusals.long === 400 && fontRefusals.traversal === 404 && fontRefusals.unknown === 404, `font refusals ${J(fontRefusals)}`);
      // The filing: a desktop push (no If-Match), a tab's star (If-Match), the desktop again.
      const desk = (id) => `/Users/someone/Library/Application Support/Vellum/boards/${id}.vellum`;
      const push = (body) => velmd.api('POST', '/api/v1/library', body);
      check((await push({ spaces: [{ name: 'Desk', boards: [desk(stressId)], pinned: false }], starred: [], trashed: [] })).status === 204, 'first push');
      const read = await velmd.api('GET', '/api/v1/library');
      const tabBody = {
        spaces: spacesOf(read.value),
        starred: [`${secondId}.vellum`],
        trashed: [],
      };
      check((await velmd.api('POST', '/api/v1/library', tabBody, 'application/json', { 'if-match': read.etag })).status === 204, 'the tab\'s star');
      const stale = await velmd.api('POST', '/api/v1/library', tabBody, 'application/json', { 'if-match': read.etag });
      check(stale.status === 409, `a stale If-Match: ${stale.status}`);
      check((await push({ spaces: [{ name: 'Desk', boards: [desk(stressId)], pinned: false }, { name: 'Desk 2', boards: [], pinned: true }], starred: [], trashed: [] })).status === 204, 'second push');
      const after = (await velmd.api('GET', '/api/v1/library')).value;
      const row = (id) => after.boards.find((b) => b.id === id);
      check(row(secondId).starred === true, `the desktop's push dropped the tab's star: ${J(after)}`);
      check(row(stressId).space === 'Desk' && after.spaces.some((sp) => sp.name === 'Desk 2' && sp.pinned), `the push's folders: ${J(after.spaces)}`);
      check(!J(after).includes('last_push'), 'GET shows last_push');
    });

    await step('stress: a corrupted board file is never rewritten, removed or renamed — by velmd or by the tab that still has it open', async () => {
      await tabReady(p1, secondId);
      await host(p1, `lib().velmShell.activate(${J(secondId)}); return true;`);
      await until('Second in front', () => host(p1, `return lib().velmShell.active === ${J(secondId)};`));
      for (let n = 0; n < 5; n++) check(await host(p1, `return paste(${J(secondId)}, 'second-' + ${n});`), 'paste not taken');
      await until('Second on velmd', async () => (await itemsOn(velmd.base, secondId, velmd.auth)) === 5, { timeout: 30000 });
      await flush(p1, 'f5');
      // Stopped as the parent going away stops it, then the file's first page overwritten.
      const gone = new Promise((resolve) => velmd.child.once('exit', resolve));
      velmd.child.stdin.end();
      velmd.child.kill('SIGTERM');
      await gone;
      const file = fileOf(secondId);
      const fd = fs.openSync(file, 'r+');
      fs.writeSync(fd, Buffer.alloc(4096, 0xab), 0, 4096, 0);
      fs.closeSync(fd);
      const sidecars = ['-wal', '-shm'].filter((s) => exists(file + s));
      const corrupt = sha(file);
      const listing = fs.readdirSync(boardsDir).sort();
      velmd = await startSidecar(dataDir, appOrigin);
      await reinit(p1, velmd);
      await reinit(p2, velmd);
      const list = await velmd.api('GET', '/api/v1/boards');
      check(list.status === 200, `the board list fails with a corrupt board: ${list.status} ${J(list.value)}`);
      check(list.value.some((row) => row.id === stressId && row.items === 420), `Stress lost from the list: ${J(list.value)}`);
      const snap = await velmd.api('GET', `/api/v1/boards/${secondId}/snapshot`);
      console.log(`     snapshot of the corrupt board: ${snap.status}; sidecars at corruption: ${J(sidecars)}; listed: ${J(list.value.find((r) => r.id === secondId) || null)}`);
      check(snap.status >= 400, `a corrupt board answered ${snap.status}`);
      // The tab that had it open keeps editing, and asks to save.
      for (let n = 0; n < 3; n++) await host(p1, `return paste(${J(secondId)}, 'after-' + ${n});`);
      const answer = await flush(p1, 'f6');
      await sleep(3000);
      check(exists(file), 'the corrupt board was removed');
      check(sha(file) === corrupt, 'the corrupt board was rewritten');
      check(J(fs.readdirSync(boardsDir).filter((f) => !f.endsWith('-shm') && !f.endsWith('-wal')).sort()) === J(listing.filter((f) => !f.endsWith('-shm') && !f.endsWith('-wal'))), `files changed: ${J(fs.readdirSync(boardsDir))}`);
      console.log(`     the open tab's flush after the corruption: ${J(answer)}`);
      check(answer.unsaved === true || answer.error, `the tab says its edits to a board velmd cannot open are saved: ${J(answer)}`);
      check(integrity(fileOf(stressId)) === 'ok', 'Stress hurt by the corrupt neighbour');
    });

    await step('purge: Delete permanently removes only that board (file, -wal, -shm); a board not in Recently deleted, or a forged id, is refused', async () => {
      const make = async (title) => (await velmd.api('POST', '/api/v1/boards', title, 'text/plain')).value.id;
      const keep = await make('Keep');
      const gone = await make('Gone');
      const copy = (await velmd.api('POST', `/api/v1/boards/${gone}/duplicate`, {})).value.id;
      const prefix = await make(`${gone} 2`);
      const filesBefore = fs.readdirSync(boardsDir).sort();
      const hashes = Object.fromEntries(filesBefore.filter((f) => f.endsWith('.vellum') && !f.startsWith(secondId)).map((f) => [f, sha(path.join(boardsDir, f))]));
      // Refused: not in Recently deleted.
      const early = await velmd.api('POST', `/api/v1/boards/${gone}/purge`, {});
      check(early.status === 409, `purging a board not in Recently deleted: ${early.status}`);
      check(exists(fileOf(gone)), 'the board went anyway');
      // Forged ids.
      for (const forged of ['..%2Fstress%2Fboards%2FKeep', '%2E%2E', 'Keep.vellum', `${encodeURIComponent('../')}${keep}`, '']) {
        const r = await velmd.api('POST', `/api/v1/boards/${forged}/purge`, {});
        check(r.status >= 400, `purge of a forged id ${forged}: ${r.status}`);
      }
      // Into Recently deleted, as the tab files it (If-Match), then purged.
      const lib = await velmd.api('GET', '/api/v1/library');
      const body = {
        spaces: spacesOf(lib.value),
        starred: lib.value.boards.filter((b) => b.starred).map((b) => `${b.id}.vellum`),
        trashed: [{ path: `${gone}.vellum`, at: Math.floor(Date.now() / 1000) }],
      };
      const filed = await velmd.api('POST', '/api/v1/library', body, 'application/json', { 'if-match': lib.etag });
      check(filed.status === 204, `trashing: ${filed.status} ${J(filed.value)}`);
      const purged = await velmd.api('POST', `/api/v1/boards/${gone}/purge`, {});
      check(purged.status === 200, `purge: ${purged.status} ${J(purged.value)}`);
      for (const suffix of ['', '-wal', '-shm']) check(!exists(fileOf(gone) + suffix), `${gone}.vellum${suffix} still there`);
      const filesAfter = fs.readdirSync(boardsDir).sort();
      const removed = filesBefore.filter((f) => !filesAfter.includes(f));
      check(removed.every((f) => f.startsWith(`${gone}.vellum`)), `purge removed ${J(removed)}`);
      for (const [f, h] of Object.entries(hashes)) {
        if (f === `${gone}.vellum`) continue;
        check(exists(path.join(boardsDir, f)), `${f} is gone`);
      }
      for (const id of [keep, copy, prefix, stressId]) check(integrity(fileOf(id)) === 'ok', `${id} damaged`);
      const listed = (await velmd.api('GET', '/api/v1/boards')).value.map((b) => b.id);
      check(!listed.includes(gone) && [keep, copy, prefix].every((id) => listed.includes(id)), `listed ${J(listed)}`);
      // Empty Recently deleted: only what is in it.
      const lib2 = await velmd.api('GET', '/api/v1/library');
      const body2 = { ...body, trashed: [{ path: `${copy}.vellum`, at: Math.floor(Date.now() / 1000) }] };
      check((await velmd.api('POST', '/api/v1/library', body2, 'application/json', { 'if-match': lib2.etag })).status === 204, 'trashing the copy');
      const emptied = await velmd.api('POST', '/api/v1/library/empty-trash', {});
      check(emptied.status === 200, `empty: ${emptied.status}`);
      check(!exists(fileOf(copy)) && exists(fileOf(keep)) && exists(fileOf(prefix)) && exists(fileOf(stressId)), 'empty-trash removed the wrong boards');
    });

    await step('purge: a board purged while a tab still has it open is not brought back by that tab', async () => {
      // Second is corrupt; use Stress's sibling made fresh and opened in host 2.
      const id = (await velmd.api('POST', '/api/v1/boards', 'Doomed', 'text/plain')).value.id;
      await hjs(p2, `hostSend('velm:open-board', { id: ${J(id)} }); return true;`);
      await tabReady(p2, id);
      check(await host(p2, `return paste(${J(id)}, 'doomed');`), 'paste');
      await until('Doomed on velmd', async () => (await itemsOn(velmd.base, id, velmd.auth)) === 1, { timeout: 30000 });
      const lib = await velmd.api('GET', '/api/v1/library');
      const body = { spaces: [], starred: [], trashed: [{ path: `${id}.vellum`, at: Math.floor(Date.now() / 1000) }] };
      check((await velmd.api('POST', '/api/v1/library', body, 'application/json', { 'if-match': lib.etag })).status === 204, 'trash');
      check((await velmd.api('POST', `/api/v1/boards/${id}/purge`, {})).status === 200, 'purge');
      check(!exists(fileOf(id)), 'not removed');
      await host(p2, `return paste(${J(id)}, 'after purge');`);
      const answer = await flush(p2, 'f7');
      await sleep(2000);
      console.log(`     the open tab's flush after the purge: ${J(answer)}`);
      check(!exists(fileOf(id)), 'the open tab brought the purged board back as a file');
    });
  } finally {
    server.closeAllConnections();
    server.close();
    if (velmd.child.exitCode === null) velmd.child.kill('SIGKILL');
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const chrome = await launchChrome();
  const only = args.only ? args.only.split(',') : null;
  try {
    if (!only || only.includes('same')) await sameBoard(chrome);
    if (!only || only.includes('stress') || only.includes('purge')) await stress(chrome);
  } finally {
    for (const page of allPages) {
      for (const line of page.exceptions) console.log(`# ${page.name} exception: ${line}`);
      for (const line of page.console) console.log(`# ${page.name} console: ${line}`);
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
// Out now: a kept-alive connection to a velmd this run killed can hold the event loop open.
process.exit(failed ? 1 : 0);
