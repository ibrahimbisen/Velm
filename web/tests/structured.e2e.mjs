#!/usr/bin/env node
// Editing what is *inside* an item, in a real browser against a real velmd: table cells, kanban
// cards and columns, mind-map ideas, chart data, and link cards from pasted words. These are
// `crates/vellum-web/src/caret.rs`, `caret/{model,widget,panel}.rs`, `clip.rs` and the
// inspector's widget sections in `web/inspect.js`. The token rules themselves are tested natively
// (`crates/vellum-web/tests/structured.rs`), and the panel's pure helpers by
// `web/tests/inspect.test.mjs`. This file checks what only a page can show: the wiring, the
// order of real events, and the panel staying true to the board while somebody uses it.
//
//   node web/tests/structured.e2e.mjs [--velmd <path>] [--chrome <path>] [--dist web/dist] [--keep]
//
// Needs a built bundle (`scripts/build-web.sh`), a built velmd (`cargo build -p velmd`) and a
// Chrome with WebGPU (headless works: the board draws on a real adapter). Only Node's own
// modules: Chrome is driven over the DevTools protocol with Node's WebSocket. The harness is
// `tools.e2e.mjs`'s, trimmed to what this file uses.
//
// Presses, double-clicks and keys are real input (`Input.dispatchMouseEvent` / `dispatchKeyEvent`,
// and `Input.insertText` for words in a panel field). A choice from a `<select>` is set in the
// page with a `change` event, because a headless select has no list to click. What the board
// did is read back from the wasm module (`velm_widget_describe`, `selection_summary`, …).
//
// ⚠ It never touches a real Velm folder. velmd gets a data folder, and Chrome a profile, made
// under the system's temporary directory and removed at the end (`--keep` keeps them, with
// the screenshots, and prints where).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

// ── arguments ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { velmd: null, chrome: null, dist: path.join(REPO, 'web', 'dist'), keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--velmd') out.velmd = argv[++i];
    else if (arg === '--chrome') out.chrome = argv[++i];
    else if (arg === '--dist') out.dist = path.resolve(argv[++i]);
    else if (arg === '--keep') out.keep = true;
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
    console.error(`structured.e2e: ${what} is not at ${file}.`);
    process.exit(2);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'velm-structured-e2e-'));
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
async function startVelmd(dataDir) {
  const port = await freePort();
  const env = { ...process.env, HOME: path.join(temp, 'home') };
  fs.mkdirSync(env.HOME);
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

// ── Chrome over the DevTools protocol ────────────────────────────────────────

/** The longest any one DevTools command may take before its step fails. */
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
      // ⚠ Bounded (VA 18:26), so a page that stops answering — sent to the background, its
      // frames stopped, an `awaitPromise` waiting on one — fails its step instead of holding
      // `velm-lock.sh` for everyone.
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
async function openPage(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = { cdp, sessionId, exceptions: [], console: [] };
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

async function navigate(page, url) {
  await page.cdp.send('Runtime.evaluate', { expression: 'window.__structuredStale = true' }, page.sessionId);
  await page.cdp.send('Page.navigate', { url }, page.sessionId);
  await until('the new page', async () => {
    const answer = await page.cdp.send(
      'Runtime.evaluate',
      { expression: "!window.__structuredStale && document.readyState === 'complete'", returnByValue: true },
      page.sessionId,
    );
    return answer.result && answer.result.value === true;
  }, { timeout: 30000 });
}

/**
 * Runs `body` (statements; `return` a JSON value) in the page, with `m` — the page's own wasm
 * module (an ES module is one instance per URL, so this is the instance `viewer.js` booted) —
 * and a few helpers: `q`, `qa`, `box(node)`, `shown(node)` and `keyed(key)`, the inspector
 * control with that `data-velm-key`.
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
    const keyed = (key) => qa('.velm-inspect [data-velm-key]').find((n) => n.dataset.velmKey === key) || null;
    ${body}
  })()`;
  const answer = await page.cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    page.sessionId,
  );
  if (answer.exceptionDetails) {
    throw new Error(`in the page: ${answer.exceptionDetails.exception?.description || answer.exceptionDetails.text}`);
  }
  return answer.result.value;
}

// ── real input ───────────────────────────────────────────────────────────────

const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
/** The board's chord modifier: ⌘ on a Mac, Ctrl elsewhere — as `tools.js` reads it. */
const COMMAND = process.platform === 'darwin' ? MOD.meta : MOD.ctrl;

async function mouse(page, type, x, y, { button = 'left', buttons = 0, clickCount = 0, modifiers = 0 } = {}) {
  await page.cdp.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount, modifiers }, page.sessionId);
}

async function hover(page, x, y) {
  await mouse(page, 'mouseMoved', x, y, { button: 'none' });
}

async function click(page, x, y, { count = 1 } = {}) {
  await hover(page, x, y);
  for (let n = 1; n <= count; n++) {
    await mouse(page, 'mousePressed', x, y, { buttons: 1, clickCount: n });
    await mouse(page, 'mouseReleased', x, y, { buttons: 0, clickCount: n });
  }
}

/**
 * A press held the way a hand holds one. A protocol click is down and up within a millisecond,
 * which no poll can land between; a person's is about a tenth of a second, which several can.
 */
async function hold(page, x, y, ms = 180) {
  await hover(page, x, y);
  await mouse(page, 'mousePressed', x, y, { buttons: 1, clickCount: 1 });
  await sleep(ms);
  await mouse(page, 'mouseReleased', x, y, { buttons: 0, clickCount: 1 });
}

const NAMED = {
  Escape: [27, 'Escape'],
  Enter: [13, 'Enter', '\r'],
  Tab: [9, 'Tab'],
  Backspace: [8, 'Backspace'],
};

/** One key, down and up. A letter without ⌘/Ctrl carries its text, so a field types it. */
async function key(page, k, modifiers = 0) {
  let vk;
  let code;
  let text;
  if (NAMED[k]) {
    [vk, code, text] = NAMED[k];
    if (modifiers) text = undefined;
  } else if (/^[a-z]$/.test(k)) {
    vk = k.toUpperCase().charCodeAt(0);
    code = `Key${k.toUpperCase()}`;
    if (!(modifiers & (MOD.meta | MOD.ctrl))) text = k;
  } else {
    throw new Error(`no key ${k}`);
  }
  const base = { key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await page.cdp.send(
    'Input.dispatchKeyEvent',
    // ⚠ `keyDown`, never `rawKeyDown`: in headless Chrome 158 on macOS a `rawKeyDown` Escape the
    // page leaves alone opens chrome://settings/help in front, and the board's frames stop (VA 18:26).
    { type: 'keyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) },
    page.sessionId,
  );
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, page.sessionId);
}

async function letters(page, word) {
  for (const k of word) await key(page, k);
}

/** Words into whatever has focus, as an input method or the emoji picker delivers them. */
async function insertText(page, text) {
  await page.cdp.send('Input.insertText', { text }, page.sessionId);
}

async function screenshot(page, name) {
  const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
  const file = path.join(temp, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  shots.push(file);
}

// ── the run ──────────────────────────────────────────────────────────────────

async function run(page, base, board) {
  const ask = (body) => js(page, body);
  const settle = () => sleep(120);
  /** The panel's reading of the lone selected widget or link cards, or `null`. */
  const describe = () => ask(`const r = m.velm_widget_describe();
    return r && r !== 'null' && r !== 'busy' ? JSON.parse(r) : null;`);
  const summary = () => ask(`return JSON.parse(m.selection_summary());`);
  const widgetEdit = (edit) => ask(`const d = JSON.parse(m.velm_widget_describe());
    return m.velm_widget_edit(JSON.stringify({ ...${J(edit)}, scene: d.scene }));`);
  const focusPart = (part) => ask(`return m.velm_widget_focus(${J(J({ part }))});`);

  /** `Camera::world_to_screen`, read from `camera_report`: CSS pixels at ratio 1. */
  const toScreen = async (wx, wy) => {
    const [zoom, cx, cy] = (await ask(`return m.camera_report();`)).split(' ').map(Number);
    return [(wx - cx) * zoom + 640, (wy - cy) * zoom + 400];
  };
  const onCanvas = async (x, y) => {
    const hit = await ask(`const n = document.elementFromPoint(${x}, ${y});
      return n === q('#canvas') ? true : n ? n.tagName + '.' + String(n.className) : 'nothing';`);
    check(hit === true, `(${x}, ${y}) is not on the canvas but on ${hit}`);
  };
  /** Places a widget from its tool, centred on (x, y), and waits for the panel's reading. */
  const place = async (tool, kind, x, y) => {
    check(await ask(`return m.set_tool(${J(tool)}) !== false;`), `the ${tool} tool would not arm`);
    await onCanvas(x, y);
    await click(page, x, y);
    return until(`a ${kind} to describe`, async () => {
      const d = await describe();
      return d && d.kind === kind ? d : false;
    });
  };
  /** An inspector control, scrolled into view, with its box and state; `null` if not drawn. */
  const control = (k) => ask(`const n = keyed(${J(k)}); if (!n) return null;
    n.scrollIntoView({ block: 'center' });
    return { ...box(n), disabled: n.disabled, title: n.title, value: n.value ?? null, tag: n.tagName };`);
  /**
   * The control once the panel draws it. The panel rebuilds on its own poll, a few frames
   * after the board changes, so a control is waited for rather than expected at once.
   */
  const drawn = (k, enabled = false) => until(`the control ${k}`, async () => {
    const c = await control(k);
    return c && (!enabled || !c.disabled) ? c : false;
  }, { timeout: 4000 });
  /** A real press on an inspector control; `ms` holds it like a hand would. */
  const press = async (k, ms = 0) => {
    const c = await drawn(k).catch(() => null);
    check(c, `no control ${k}`);
    check(!c.disabled, `${k} is greyed: ${c.title}`);
    if (ms) await hold(page, c.cx, c.cy, ms);
    else await click(page, c.cx, c.cy);
    await settle();
    return c;
  };
  /** A real click into an inspector field, its words selected for replacing. */
  const into = async (k) => {
    const c = await drawn(k).catch(() => null);
    check(c && /^(INPUT|TEXTAREA)$/.test(c.tag), `no field ${k}`);
    await click(page, c.cx, c.cy);
    await ask(`const n = keyed(${J(k)}); n.select(); return document.activeElement === n;`);
    return c;
  };
  /** A `<select>`'s choice, made in the page: a headless select has no list to click. */
  const choose = async (k, value) => {
    await drawn(k).catch(() => null);
    return ask(`const n = keyed(${J(k)});
      if (!n) return false;
      n.value = ${J(value)};
      n.dispatchEvent(new Event('change', { bubbles: true }));
      return n.value === ${J(value)};`);
  };
  const columns = async () => (await describe()).columns.map((c) => ({ id: c.id, title: c.title, cards: c.cards.map((k) => k.id) }));

  await step('boot: the board opens, editing on, and the properties panel opens', async () => {
    await navigate(page, `${base}index.html?board=${board}&debug=1&theme=light`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('the inspector toggle', () => ask(`return shown(q('.velm-inspect-toggle'));`));
    check((await ask(`return m.can_edit();`)) === 'yes', 'editing is off');
    await ask(`m.zoom_by(0.5); return true;`);
    const toggle = await ask(`return box(q('.velm-inspect-toggle'));`);
    await click(page, toggle.cx, toggle.cy);
    await until('the panel', () => ask(`return shown(q('.velm-inspect'));`));
  });

  // ── tables ─────────────────────────────────────────────────────────────────
  let table = null;
  await step('table: placed from its tool, described, with the table rows and the cell hint', async () => {
    const d = await place('table', 'table', 330, 230);
    check(d.rows === 3 && d.cols === 3 && d.header_rows === 1 && d.cell === null, `table ${J(d)}`);
    table = (await summary()).bounds;
    const look = await until('the Table section', async () => {
      const now = await ask(`return { sections: qa('.velm-inspect-section').map((n) => n.textContent),
        hint: qa('.velm-inspect-hint').map((n) => n.textContent).join(' ') };`);
      return now.sections.length ? now : false;
    });
    check(look.sections[0] === 'Table', `sections ${J(look.sections)}`);
    check(/Double-click a cell/.test(look.hint), `hint ${J(look.hint)}`);
  });

  await step('table: a double-click types into a cell, Tab moves on, Escape keeps the words', async () => {
    // Row 0 of the template is about 32 board units tall; a third of the width is a column.
    const [x, y] = await toScreen(table.x + table.w / 6, table.y + 16);
    await onCanvas(x, y);
    await click(page, x, y, { count: 2 });
    await until('a caret in cell 0,0', () => ask(`return m.velm_caret_report().includes('cell:0,0');`));
    await letters(page, 'name');
    await key(page, 'Tab');
    await until('the caret in cell 0,1', () => ask(`return m.velm_caret_report().includes('cell:0,1');`));
    await letters(page, 'age');
    await key(page, 'Escape');
    await until('the caret closed', async () => !(await ask(`return m.velm_caret_open();`)));
    check(await focusPart({ cell: [0, 0] }), 'cell 0,0 could not be chosen');
    check((await describe()).cell.text === 'name', 'cell 0,0 lost its words');
    check(await focusPart({ cell: [0, 1] }), 'cell 0,1 could not be chosen');
    check((await describe()).cell.text === 'age', 'cell 0,1 lost its words');
  });

  await step('table: the panel adds a row below the chosen cell, and one undo takes it away', async () => {
    check(await focusPart({ cell: [0, 0] }), 'cell 0,0 could not be chosen');
    await press('table:row-below');
    await until('4 rows', async () => (await describe()).rows === 4);
    check(await ask(`return m.velm_undo();`), 'nothing to undo');
    await until('3 rows again', async () => (await describe()).rows === 3);
    check(await ask(`return m.velm_redo();`), 'nothing to redo');
    await until('4 rows again', async () => (await describe()).rows === 4);
  });

  await step('table: italic turns on from the panel, words typed into it draw, and the board keeps running', async () => {
    // The browser's engine has no italic face; `vellum-text` slants the upright one instead. An
    // italic run used to panic cosmic-text and stop the module on the next frame.
    check(await focusPart({ cell: [1, 0] }), 'cell 1,0 could not be chosen');
    await press('table:italic');
    await until('italic on', async () => (await describe()).cell?.resolved?.italic === true);
    check((await describe()).cell.own.italic === true, 'italic is not the cell\'s own');
    const [x, y] = await toScreen(table.x + table.w / 6, table.y + 16);
    await onCanvas(x, y);
    await click(page, x, y, { count: 2 });
    await until('a caret in cell 0,0', () => ask(`return m.velm_caret_report().includes('cell:0,0');`));
    for (let i = 0; i < 3; i += 1) await key(page, 'Tab');
    await until('the caret in cell 1,0', () => ask(`return m.velm_caret_report().includes('cell:1,0');`));
    await letters(page, 'slanted');
    await key(page, 'Escape');
    await until('the caret closed', async () => !(await ask(`return m.velm_caret_open();`)));
    // Several frames drawn with the italic run in them, and the module still answers.
    await ask(`await new Promise((r) => setTimeout(r, 400)); return true;`);
    check(typeof (await ask(`return m.selection_summary();`)) === 'string', 'the module stopped answering');
    check(await focusPart({ cell: [1, 0] }), 'cell 1,0 could not be chosen');
    const d = await describe();
    check(d.cell.text === 'slanted' && d.cell.resolved.italic === true, `cell 1,0 ${J(d.cell)}`);
    await screenshot(page, 'table-italic');
    check((await widgetEdit({ op: 'cell_style', row: 1, col: 0, key: 'bold', value: true })) === '', 'bold refused');
    check((await describe()).cell.own.bold === true, 'bold did not land');
  });

  // ── kanban ─────────────────────────────────────────────────────────────────
  let kanban = null;
  await step('kanban: placed from its tool, with a row per column and a card picker', async () => {
    const d = await place('kanban', 'kanban', 330, 560);
    check(d.columns.length === 3 && d.columns[0].cards.length === 3, `kanban ${J(d.columns)}`);
    for (const column of d.columns) await drawn(`kanban:column-title:${column.id}`);
    await drawn('kanban:pick');
    kanban = (await summary()).bounds;
  });

  await step('kanban: words typed into a card, then a held press: the words and the press both land', async () => {
    const [first] = await columns();
    const card = first.cards[1];
    check(await choose('kanban:pick', String(card)), 'the card could not be chosen');
    await drawn('kanban:card-label');
    const before = (await describe()).columns[0].cards[1].label;
    // Into the field at its end, so the words are added to the card's, not put in their place.
    const field = await control('kanban:card-label');
    await click(page, field.right - 12, field.cy);
    await insertText(page, ' now');
    // The press takes focus, the field commits on blur, and the board changes under the
    // pointer. The panel used to rebuild there and the release found a different button.
    await press('kanban:card-add', 180);
    const after = await until('a new card under it', async () => {
      const d = await describe();
      const cards = d.columns[0].cards;
      return cards.length === 4 && cards[1].id === card ? d : false;
    });
    check(after.columns[0].cards[1].label === `${before} now`, `words ${J(after.columns[0].cards[1].label)}`);
    const added = after.columns[0].cards[2].id;
    check(J(after.focus) === J({ card: added }), `focus ${J(after.focus)}, expected the new card ${added}`);
  });

  await step('kanban: a press on a panel the board has moved past acts on the board as it is now', async () => {
    const d = await describe();
    const card = d.focus.card;
    const last = d.columns[d.columns.length - 1];
    await into('kanban:card-label');
    await insertText(page, 'Nine');
    // Somebody else moves the card while the field still holds unsent words, so the panel
    // defers its rebuild and goes on showing the card in its old column.
    check((await widgetEdit({ op: 'move_card', card, column: last.id, index: last.cards.length })) === '', 'the move was refused');
    await sleep(400);
    const stale = await control('kanban:card-column');
    check(stale.value === String(d.columns[0].id), `the panel did not wait: it shows column ${stale.value}`);
    await press('kanban:card-up', 180);
    const after = await until('the card first in its new column', async () => {
      const now = await describe();
      const column = now.columns.find((c) => c.id === last.id);
      return column.cards[0].id === card ? now : false;
    });
    check(!after.columns[0].cards.some((k) => k.id === card), 'the card went back to its old column');
    const label = after.columns.find((c) => c.id === last.id).cards[0].label;
    check(label === 'Nine', `words ${J(label)}`);
  });

  await step('kanban: the panel adds, names and moves a column; one undo each', async () => {
    const before = await columns();
    await press('kanban:add-column');
    const added = await until('a fourth column', async () => {
      const now = await columns();
      return now.length === before.length + 1 ? now[now.length - 1] : false;
    });
    await into(`kanban:column-title:${added.id}`);
    await insertText(page, 'Blocked');
    await key(page, 'Enter');
    await until('the column named', async () => (await columns()).some((c) => c.id === added.id && c.title === 'Blocked'));
    await press(`kanban:column-left:${added.id}`);
    await until('the column moved left', async () => {
      const now = await columns();
      return now[now.length - 2].id === added.id;
    });
    check(await ask(`return m.velm_undo();`), 'nothing to undo');
    await until('the move undone', async () => {
      const now = await columns();
      return now[now.length - 1].id === added.id;
    });
  });

  await step('kanban: ⌘⌫ on the last column is refused with a notice, panel closed or not', async () => {
    for (const column of (await columns()).slice(1)) {
      check((await widgetEdit({ op: 'remove_kanban_column', column: column.id })) === '', `column ${column.id} stayed`);
    }
    check((await columns()).length === 1, 'more than one column left');
    // The column's header: the template draws it about 64 board units below the top edge.
    const [x, y] = await toScreen(kanban.x + 40, kanban.y + 64);
    await onCanvas(x, y);
    await click(page, x, y, { count: 2 });
    await until('a caret in the column header', () => ask(`return m.velm_caret_report().includes('column:');`));
    await key(page, 'Backspace', COMMAND);
    const toast = await until('the notice', () => ask(`const t = q('.velm-inspect-toast');
      return shown(t) ? t.textContent : false;`));
    check(toast === 'A kanban board keeps its last column', `notice ${J(toast)}`);
    check((await columns()).length === 1, 'the last column went');
    await key(page, 'Escape');
    await until('the caret closed', async () => !(await ask(`return m.velm_caret_open();`)));
    await screenshot(page, 'kanban-notice');
  });

  // ── mind maps ──────────────────────────────────────────────────────────────
  await step('mind map: add a child, name it, fold and unfold its branch', async () => {
    const d = await place('mindmap', 'mindmap', 820, 230);
    const branch = d.nodes.find((n) => n.depth === 1);
    check(branch, 'no branch in the template');
    check(await choose('mindmap:pick', branch.id), 'the branch could not be chosen');
    await until('the branch chosen', async () => (await describe()).focus === branch.id);
    await press('mindmap:child');
    const child = await until('a new child', async () => {
      const now = await describe();
      return now.focus !== branch.id && now.node.text === '' ? now.focus : false;
    });
    await into('mindmap:text');
    await insertText(page, 'Fresh');
    await key(page, 'Enter');
    await until('the child named', async () => (await describe()).nodes.some((n) => n.id === child && n.text === 'Fresh'));
    check(await choose('mindmap:pick', branch.id), 'the branch could not be chosen again');
    await until('the branch chosen', async () => (await describe()).focus === branch.id);
    await press('mindmap:fold');
    await until('the branch folded', async () => (await describe()).node.collapsed === true);
    await press('mindmap:fold');
    await until('the branch unfolded', async () => (await describe()).node.collapsed === false);
  });

  // ── charts ─────────────────────────────────────────────────────────────────
  await step('chart: type, gridlines, a value and a category, from the panel', async () => {
    const d = await place('chart', 'chart', 820, 560);
    check(d.data.shape === 'categories' && d.type === 'bar', `chart ${J(d.type)} ${J(d.data.shape)}`);
    await drawn('chart:type');
    const scatter = await ask(`return qa('option', keyed('chart:type')).find((o) => o.value === 'scatter').disabled;`);
    check(scatter, 'scatter is offered for categorical data');
    check(await choose('chart:type', 'line'), 'the type could not be chosen');
    await until('a line chart', async () => (await describe()).type === 'line');
    await press('chart:grid:false');
    await until('no gridlines', async () => (await describe()).gridlines === false);
    await into('chart:value:0:1');
    await insertText(page, '21.75');
    await key(page, 'Enter');
    await until('the value', async () => (await describe()).data.series[0].values[1] === 21.75);
    await press('chart:add-category');
    const after = await until('a fifth category', async () => {
      const now = await describe();
      return now.data.categories.length === 5 ? now : false;
    });
    check(after.data.categories[4] === 'Category 5', `category ${J(after.data.categories[4])}`);
  });

  // ── link cards and pasted words ────────────────────────────────────────────
  await step('paste: an address makes a link card, and the panel switches how much of it shows', async () => {
    check((await ask(`return m.velm_paste_text('  https://example.com/docs?x=1  ');`)) === 1, 'nothing was made');
    const s = await summary();
    check(J(s.kinds) === J(['link_preview']), `made ${J(s.kinds)}`);
    const d = await until('the link reading', describe);
    check(d.kind === 'link' && d.mode === 'card' && d.url === 'https://example.com/docs?x=1', `link ${J(d)}`);
    check(d.provider === 'Example', `provider ${J(d.provider)}`);
    await press('link-mode:large');
    await until('Large', async () => (await describe()).mode === 'large');
    await until('the no-picture line', () => ask(`return qa('.velm-inspect-hint').some((n) => n.textContent === 'No preview image fetched yet');`));
    check(await ask(`return m.velm_undo();`), 'nothing to undo');
    await until('Card again', async () => (await describe()).mode === 'card');
  });

  let picture = null;
  await step('link fill: a card asks for what it lacks, takes an answer as one undo step, and waits for a caret', async () => {
    const url = 'https://example.com/docs?x=1';
    const wanted = async () => JSON.parse(await ask(`return m.velm_link_wants();`)).find((w) => w.url === url) || null;
    const want = await wanted();
    check(want && want.image === true && /^\d+@\d+$/.test(want.doc), `wants ${J(want)}`);
    const scene = await ask(`return m.velm_scene_of(${J(want.doc)});`);
    check(scene >= 0, `the card's document id ${want.doc} is not on the board (${scene})`);
    const fill = (fields) => ask(`return m.velm_link_fill(${J(J([{ doc: want.doc, url, ...fields }]))});`);
    const card = async () => {
      check(await ask(`return m.velm_select_match(${scene});`), 'the card could not be selected');
      return until('the link reading', async () => {
        const d = await describe();
        return d && d.kind === 'link' ? d : false;
      });
    };

    // A real picture in the blob store, as the preview route stores one: the card draws it.
    const hash = await ask(`
      const canvas = document.createElement('canvas');
      canvas.width = 96; canvas.height = 54;
      const g = canvas.getContext('2d');
      g.fillStyle = '#3d7bd9'; g.fillRect(0, 0, 96, 54);
      g.fillStyle = '#f2c14e'; g.fillRect(12, 12, 30, 30);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const hash = m.velm_picture_hash(bytes);
      const sent = await fetch('/api/v1/blobs/' + hash, { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream' }, body: bytes });
      if (!sent.ok && sent.status !== 409) throw new Error('blob upload: ' + sent.status);
      return hash;`);
    check(/^[0-9a-f]{64}$/.test(hash), `hash ${J(hash)}`);
    picture = hash;

    // Native's `busy_with_a_group`: a caret and an eraser sweep each hold the board's undo group,
    // and a background answer waits for them rather than ending them. An eraser that is only
    // armed holds nothing (`ToolState::is_erasing`); the sweep half is checked mid-sweep in
    // `tools.e2e.mjs`'s eraser step.
    const [x, y] = await toScreen(table.x + table.w / 6, table.y + 16);
    await onCanvas(x, y);
    await click(page, x, y, { count: 2 });
    await until('a caret in a cell', () => ask(`return m.velm_caret_report().includes('cell:');`));
    check((await fill({ title: 'Example docs' })) === 'busy', 'a fill ran inside a caret');
    await key(page, 'Escape');
    await until('the caret closed', async () => !(await ask(`return m.velm_caret_open();`)));
    check((await wanted()) !== null, 'a refused fill wrote something');

    // Gaps only: the title, the picture and the icon fill in; the provider the host gave stays.
    check((await fill({ title: 'Example docs', provider: 'Somebody else', thumbnail: hash, favicon: hash })) === '', 'the fill was refused');
    let d = await card();
    check(d.provider === 'Example' && d.has_image === true, `after the fill ${J(d)}`);
    check((await wanted()) === null, 'a filled card still asks');
    // A second answer for what the card already has writes nothing (a description, which it
    // still lacks, would be filled: that is the native rule, tested in `tests/structured.rs`).
    check((await fill({ title: 'Another title', provider: 'Other', thumbnail: hash, favicon: hash })) === '', 'a second answer was refused');

    // One step: one undo takes the whole fill back, so the second answer wrote nothing.
    check(await ask(`return m.velm_undo();`), 'nothing to undo');
    d = await card();
    check(d.has_image === false && (await wanted()) !== null, `one undo did not take the fill back ${J(d)}`);
    check(await ask(`return m.velm_redo();`), 'nothing to redo');
    check((await card()).has_image === true, 'redo did not put the fill back');
    check(await ask(`return m.velm_undo();`), 'nothing to undo');
    check((await card()).has_image === false, 'undo again');
    check((await ask(`return m.velm_link_fill('not json');`)).startsWith('that is not a list'), 'bad JSON was taken');
  });

  await step('link fill: web/links.js asks the preview route for the card on screen, fills it in, and asks once', async () => {
    const url = 'https://example.com/docs?x=1';
    check(picture, 'no picture from the step before');
    // The bundle does not ship `links.js` until the page mounts it, and the page's policy allows
    // scripts from its own origin only. So its source is evaluated here, `export`s removed.
    const source = fs.readFileSync(path.join(REPO, 'web', 'links.js'), 'utf8').replace(/^export (function|const) /gm, '$1 ');
    const wants = async () => JSON.parse(await ask(`return m.velm_link_wants();`)).find((w) => w.url === url) || null;
    check((await wants()) !== null, 'the card is not asking');
    check(await ask(`
      window.__velmLinks = (() => { ${source}
        return { mountLinkPreviews }; })();
      window.__linkCalls = [];
      // velmd's route, as VB's sidecar answers it: words, and the picture and icon as blob hashes.
      const route = async (address) => {
        window.__linkCalls.push(String(address));
        return new Response(JSON.stringify({ url: ${J(url)}, title: 'Example docs', description: 'How the example works',
          provider: 'Somebody else', thumbnail: ${J(picture)}, favicon: ${J(picture)} }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      };
      window.__linkLoop = window.__velmLinks.mountLinkPreviews(m, { apiBase: '', win: { fetch: route,
        setTimeout: (f, ms) => window.setTimeout(f, ms), clearTimeout: (t) => window.clearTimeout(t), document } });
      return Boolean(window.__linkLoop);`), 'the loop did not mount');
    await until('the card filled in', async () => (await wants()) === null, { timeout: 8000 });
    const calls = await ask(`return window.__linkCalls;`);
    check(calls.length === 1 && calls[0] === `/api/v1/link-preview?url=${encodeURIComponent(url)}&image=1`, `asked ${J(calls)}`);
    const d = await until('the link reading', async () => {
      const now = await describe();
      return now && now.kind === 'link' ? now : false;
    });
    check(d.has_image === true && d.provider === 'Example', `filled ${J(d)}`);
    await until('the panel on the card', () => ask(`return qa('.velm-inspect-section').map((n) => n.textContent).includes('Link');`));
    await screenshot(page, 'link-card-filled');

    // Native's dedup: a card is asked for once a session. Undone, it lacks everything again, and
    // the loop still does not ask a second time.
    check(await ask(`return m.velm_undo();`), 'the fill was not an undo step');
    await until('the card blank again', async () => (await wants()) !== null);
    await ask(`await new Promise((r) => setTimeout(r, 2000)); return true;`);
    check((await ask(`return window.__linkCalls.length;`)) === 1, 'the loop asked for the same card twice');
    await ask(`window.__linkLoop.stop(); return true;`);
  });

  await step('paste: short words make a sticky, long ones a text item, blank ones nothing', async () => {
    check((await ask(`return m.velm_paste_text('Buy milk');`)) === 1, 'no sticky');
    check(J((await summary()).kinds) === J(['sticky']), 'not a sticky');
    check((await ask(`return m.velm_paste_text('x'.repeat(281));`)) === 1, 'no text item');
    check(J((await summary()).kinds) === J(['text']), 'not a text item');
    check((await ask(`return m.velm_paste_text('   ');`)) === 0, 'blank words made something');
    check((await ask(`return m.velm_paste_text('javascript:alert(1)');`)) === 1, 'no sticky for a script address');
    check(J((await summary()).kinds) === J(['sticky']), 'a script address became a link card');
  });

  // ── locks ──────────────────────────────────────────────────────────────────
  await step('lock: a locked widget greys its rows with the way out, and refuses an edit', async () => {
    // A real click on the chart's middle selects it in place of the pasted sticky. Not
    // Escape first: an Escape on an idle board leaves the board (`chrome.js`).
    await onCanvas(820, 560);
    await click(page, 820, 560);
    await until('the chart selected', async () => (await describe())?.kind === 'chart');
    // Scrolled into view first: the header scrolls with the panel, and a row lower down may
    // have been scrolled to since.
    const padlockBox = () => ask(`const b = qa('.velm-inspect button').find((n) => /^(Lock|Unlock)/.test(n.getAttribute('aria-label') || ''));
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      return box(b);`);
    const padlock = await padlockBox();
    check(padlock, 'no padlock in the header');
    await click(page, padlock.cx, padlock.cy);
    await until('locked', async () => (await describe()).locked === true);
    const add = await until('the greyed row', async () => {
      const c = await control('chart:add-category');
      return c && c.disabled ? c : false;
    });
    check(/Unlock it in the header/.test(add.title), `why ${J(add.title)}`);
    check(/locked/.test(await widgetEdit({ op: 'add_category', name: 'Z' })), 'a locked chart took an edit');
    // Found again: the header is rebuilt with the lock, and the padlock is a new button.
    const unlock = await padlockBox();
    check(unlock, 'no padlock on the locked chart');
    await screenshot(page, 'locked-chart');
    await click(page, unlock.cx, unlock.cy);
    await until('unlocked', async () => (await describe()).locked === false).catch(async (error) => {
      const state = await ask(`const b = qa('.velm-inspect button')[0];
        return { first: b && b.getAttribute('aria-label'), note: q('.velm-inspect-note').textContent,
          at: ${J([unlock.cx, unlock.cy])}, hit: (() => { const n = document.elementFromPoint(${unlock.cx}, ${unlock.cy});
            return n ? n.tagName + '.' + n.className + ' ' + (n.getAttribute('aria-label') || '') : null; })() };`);
      throw new Error(`${error.message} — ${J(state)}`);
    });
    await screenshot(page, 'unlocked-chart');
  });
}

async function main() {
  const data = path.join(temp, 'data');
  fs.mkdirSync(data);
  const velmd = await startVelmd(data);
  const made = await (await fetch(`${velmd.base}api/v1/boards`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'Structured',
  })).json();
  const chrome = await launchChrome();
  let page = null;
  try {
    page = await openPage(chrome.cdp);
    await run(page, velmd.base, made.id);
  } finally {
    if (page) {
      for (const line of page.exceptions) console.log(`# exception: ${line}`);
      for (const line of page.console) console.log(`# console: ${line}`);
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
  // Every child gone before its folder is: Chrome's helpers write into the profile as they
  // stop, and a folder emptied under them failed the removal (ENOTEMPTY) after a passing run,
  // leaving the run red and the temp folder behind (QA-VELM2).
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
