#!/usr/bin/env node
// The tool layer in a real browser, against a real velmd: the palette and its four pickers,
// the gestures they arm, the board's keys, snapping, connector ports and ends, and the caret's
// keyboard and blink — `web/tools.js` and `crates/vellum-web/src/{tools,handles,edit}.rs`, the
// parts the pure tests (`crates/vellum-web/tests/tools_logic.rs`) can only check in pieces.
//
//   node web/tests/tools.e2e.mjs [--velmd <path>] [--chrome <path>] [--dist web/dist] [--keep]
//                                [--only <words>]
//
// `--only` runs just the steps whose name holds the words. Most steps go on from the board the
// one before left, so it is for the self-contained ones (each opens a board of its own).
//
// Needs a built bundle (`scripts/build-web.sh`), a built velmd (`cargo build -p velmd`) and a
// Chrome with WebGPU (headless works: the board draws on a real adapter). Only Node's own
// modules: Chrome is driven over the DevTools protocol with Node's WebSocket.
//
// Every press and key is real input (`Input.dispatchMouseEvent` / `dispatchKeyEvent`), so the
// page's own listeners run in their own order — a fixture that called the handlers would start
// downstream of exactly the ordering this file exists to check. What the board did is read
// back from the wasm module's reports (`velm_tool_report`, `selection_summary`, …) and from an
// SVG export, never from pixels — except the caret's blink, which only pixels can show.
//
// ⚠ It never touches a real Velm folder. velmd gets a data folder, and Chrome a profile, made
// under the system's temporary directory and removed at the end (`--keep` keeps them, with
// the screenshots, and prints where).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decode } from './decode-png.mjs';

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
    console.error(`tools.e2e: ${what} is not at ${file}.`);
    process.exit(2);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'velm-tools-e2e-'));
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
  if (args.only && !name.includes(args.only)) return;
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
/**
 * velmd serving the bundle on loopback. `sidecar: true` runs it as an app runs it, with a token,
 * which is the only way it serves the machine's fonts (`crates/velmd/src/fonts.rs`): the page
 * then signs in with `?token=` as a standalone link does, and `token` is the harness's own.
 */
async function startVelmd(dataDir, { sidecar = false } = {}) {
  const port = await freePort();
  const env = { ...process.env };
  delete env.VELMD_TOKEN;
  const token = sidecar ? randomBytes(32).toString('hex') : null;
  if (token) env.VELMD_TOKEN = token;
  const argv = ['serve', '--data-dir', dataDir, '--port', String(port), '--web', args.dist];
  if (sidecar) argv.splice(1, 0, '--sidecar');
  // A sidecar leaves when its stdin closes, as when its app goes away: the pipe stays open.
  const child = spawn(args.velmd, argv, {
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
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  await until('velmd', async () => (await fetch(`${base}api/v1/health`, { headers })).ok, { timeout: 30000 });
  return { child, base, token, headers };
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
  await page.cdp.send('Runtime.evaluate', { expression: 'window.__toolsStale = true' }, page.sessionId);
  await page.cdp.send('Page.navigate', { url }, page.sessionId);
  await until('the new page', async () => {
    const answer = await page.cdp.send(
      'Runtime.evaluate',
      { expression: "!window.__toolsStale && document.readyState === 'complete'", returnByValue: true },
      page.sessionId,
    );
    return answer.result && answer.result.value === true;
  }, { timeout: 30000 });
}

/**
 * Runs `body` (statements; `return` a JSON value) in the page, with `m` — the page's own wasm
 * module (an ES module is one instance per URL, so this is the instance `viewer.js` booted) —
 * and a few helpers: `q`, `qa`, `box(node)`, `shown(node)` and `tool(label)`.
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
    const tool = (label) => q('.velm-tools [aria-label="' + label + '"]');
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

/** A press, a move in `steps` per leg (through `via` when given), and a release. */
async function drag(page, from, to, { steps = 14, modifiers = 0, via = null } = {}) {
  await hover(page, from[0], from[1], modifiers);
  await mouse(page, 'mousePressed', from[0], from[1], { buttons: 1, clickCount: 1, modifiers });
  const legs = via ? [[from, via], [via, to]] : [[from, to]];
  for (const [a, b] of legs) {
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await mouse(page, 'mouseMoved', a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, { buttons: 1, modifiers });
      await sleep(12);
    }
  }
  await mouse(page, 'mouseReleased', to[0], to[1], { buttons: 0, clickCount: 1, modifiers });
}

const NAMED = {
  Escape: [27, 'Escape'],
  Delete: [46, 'Delete'],
  ArrowRight: [39, 'ArrowRight'],
  ArrowDown: [40, 'ArrowDown'],
};

/** One key, down and up. A letter without ⌘/Ctrl carries its text, so a field types it. */
async function key(page, k, modifiers = 0) {
  let vk;
  let code;
  let text;
  if (NAMED[k]) [vk, code] = NAMED[k];
  else if (/^[a-z]$/i.test(k)) {
    vk = k.toUpperCase().charCodeAt(0);
    code = `Key${k.toUpperCase()}`;
    if (!(modifiers & (MOD.meta | MOD.ctrl))) text = modifiers & MOD.shift ? k.toUpperCase() : k;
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

async function screenshot(page, name) {
  const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
  const file = path.join(temp, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  shots.push(file);
}

// ── the run ──────────────────────────────────────────────────────────────────

async function run(page, base, board) {
  const ask = (body) => js(page, body);
  const items = () => ask(`return Number(m.velm_tool_report().split(' ')[4]);`);
  const summary = () => ask(`return JSON.parse(m.selection_summary());`);
  const bounds = async () => (await summary()).bounds;
  const settings = () => ask(`return JSON.parse(m.velm_tool_settings());`);
  const armed = () => ask(`return m.current_tool();`);
  const caretOpen = () => ask(`return m.velm_caret_open() === true;`);
  const selected = () => ask(`return m.velm_selection_count();`);
  const svg = () => ask(`return m.export_board('svg');`);
  const notices = () => ask(`return window.__toolsNotices.slice();`);
  const popover = () => ask(`const p = q('.velm-tools-pop');
    return { shown: shown(p), flyout: p.dataset.flyout || null, box: box(p), role: p.getAttribute('role'), label: p.getAttribute('aria-label') };`);
  const menuShown = () => ask(`return shown(q('.velm-tools-menu'));`);
  const settle = () => sleep(80);
  const busy = () => ask(`return m.velm_caret_open() === true || m.velm_selection_count() > 0 || m.current_tool() !== 'select'
    || shown(q('.velm-tools-pop')) || shown(q('.velm-tools-menu'));`);

  /** `Camera::world_to_screen`, read from `camera_report`: CSS pixels at ratio 1. */
  const toScreen = async (wx, wy) => {
    const [zoom, cx, cy] = (await ask(`return m.camera_report();`)).split(' ').map(Number);
    return [(wx - cx) * zoom + 640, (wy - cy) * zoom + 400];
  };
  const centre = (b) => toScreen(b.x + b.w / 2, b.y + b.h / 2);

  const onCanvas = async (x, y) => {
    const hit = await ask(`const n = document.elementFromPoint(${x}, ${y});
      return n === q('#canvas') ? true : n ? n.tagName + '.' + String(n.className) : 'nothing';`);
    check(hit === true, `(${x}, ${y}) is not on the canvas but on ${hit}`);
  };
  const press = async (label) => {
    const b = await ask(`return box(tool(${J(label)}));`);
    check(b, `no ${label} button`);
    await click(page, b.cx, b.cy);
    await settle();
    return b;
  };
  const selectAt = async (x, y) => {
    await onCanvas(x, y);
    await click(page, x, y);
    await settle();
  };
  /** Escape, only with something to unwind: an idle Escape leaves the board (`chrome.js`). */
  const escape = async () => {
    check(await busy(), 'Escape asked for on an idle board');
    await key(page, 'Escape');
    await settle();
  };
  const idle = async () => {
    for (let i = 0; i < 4; i++) {
      if (!(await busy())) return;
      await key(page, 'Escape');
      await settle();
    }
    throw new Error('the board would not settle');
  };
  const segment = async (label) => {
    const b = await ask(`return box(qa('.velm-tools-pop .velm-tools-seg-btn').find((n) => n.textContent === ${J(label)}));`);
    check(b, `no ${label} segment`);
    await click(page, b.cx, b.cy);
    await settle();
  };

  await step('boot: the board opens with editing on and Select armed', async () => {
    await navigate(page, `${base}index.html?board=${board}&debug=1&theme=light`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('the palette', () => ask(`return Boolean(tool('Shape'));`));
    await sleep(500);
    check((await ask(`return m.velm_edit_report().split(' ')[0];`)) === '1', 'editing is off');
    check((await armed()) === 'select', 'not on Select');
    // What `tools.js` says, kept: the status line only ever shows the latest sentence.
    await ask(`window.__toolsNotices = []; const line = q('#velm-status');
      new MutationObserver(() => window.__toolsNotices.push(line.textContent)).observe(line, { childList: true, characterData: true, subtree: true });
      return true;`);
  });

  // ── the shape picker ───────────────────────────────────────────────────────
  await step('shape picker: beside the palette at its button, 41 tiles in two groups, the armed shape pressed, no focus taken', async () => {
    const button = await press('Shape');
    const pop = await until('the shape picker', async () => {
      const p = await popover();
      return p.shown && p.flyout === 'shape' ? p : false;
    });
    const palette = await ask(`return box(q('.velm-tools'));`);
    const look = await ask(`const p = q('.velm-tools-pop'); return {
      tiles: qa('.velm-tools-shape', p).length,
      sections: qa('.velm-tools-section', p).map((n) => n.textContent),
      pressed: qa('.velm-tools-shape[aria-pressed="true"]', p).map((n) => n.getAttribute('aria-label')),
      focus: document.activeElement === q('.velm-tools-search', p) };`);
    check(look.tiles === 41, `${look.tiles} tiles`);
    check(J(look.sections) === J(['Basic', 'Flowchart']), `sections ${J(look.sections)}`);
    check(J(look.pressed) === J(['Rectangle']), `pressed ${J(look.pressed)}`);
    check(!look.focus, 'the search took the keyboard on opening');
    check(Math.abs(pop.box.x - (palette.right + 8)) < 1.5, `picker at x ${pop.box.x}, palette ends at ${palette.right}`);
    check(Math.abs(pop.box.y - button.y) < 1.5, `picker top ${pop.box.y}, button top ${button.y}`);
    check(pop.role === 'dialog' && pop.label, `role ${pop.role}, label ${pop.label}`);
    await screenshot(page, 'shape-picker');
  });

  await step('shape search: real keys filter by name, arm nothing, and say when nothing matches', async () => {
    const field = await ask(`return box(q('.velm-tools-search'));`);
    await click(page, field.cx, field.cy);
    for (const letter of 'rect') await key(page, letter);
    await settle();
    const found = await ask(`const p = q('.velm-tools-pop'); return {
      value: q('.velm-tools-search').value, tool: m.current_tool(), flyout: p.dataset.flyout || null,
      visible: qa('.velm-tools-shape', p).filter((n) => !n.hidden).map((n) => n.dataset.index).join(' '),
      wanted: m.velm_shape_search('rect') };`);
    check(found.value === 'rect', `the field holds ${J(found.value)}`);
    check(found.tool === 'shape' && found.flyout === 'shape', `typing R changed the tool or closed the picker: ${J(found)}`);
    check(found.visible === found.wanted && found.wanted !== '', `shown ${found.visible}, search says ${found.wanted}`);
    await ask(`const f = q('.velm-tools-search'); f.value = ''; f.dispatchEvent(new Event('input')); return true;`);
    for (const letter of 'zqx') await key(page, letter);
    await settle();
    const none = await ask(`const p = q('.velm-tools-pop'); return {
      visible: qa('.velm-tools-shape', p).filter((n) => !n.hidden).length,
      sections: qa('.velm-tools-section', p).filter((n) => !n.hidden).length,
      empty: shown(q('.velm-tools-empty', p)) };`);
    check(none.visible === 0 && none.sections === 0 && none.empty, `no-match state ${J(none)}`);
    await ask(`const f = q('.velm-tools-search'); f.value = ''; f.dispatchEvent(new Event('input')); return true;`);
    check((await ask(`return qa('.velm-tools-pop .velm-tools-shape').filter((n) => !n.hidden).length;`)) === 41, 'not all back');
  });

  let diamond = null;
  await step('shape pick: Diamond arms the shape tool with it and closes the picker', async () => {
    const tile = await ask(`const n = q('.velm-tools-pop .velm-tools-shape[aria-label="Diamond"]');
      return n ? { ...box(n), index: Number(n.dataset.index) } : null;`);
    check(tile, 'no Diamond tile');
    await click(page, tile.cx, tile.cy);
    await settle();
    check(!(await popover()).shown, 'the picker stayed open');
    check((await armed()) === 'shape', 'the shape tool is not armed');
    check((await settings()).shape === tile.index, 'the chosen shape is not Diamond');
    check((await ask(`return tool('Shape').getAttribute('aria-pressed');`)) === 'true', 'Shape is not pressed');
  });

  await step('shape place: a sweep makes a diamond, the caret opens in it with the keyboard, the tool disarms', async () => {
    const before = await items();
    await onCanvas(700, 240);
    await drag(page, [700, 240], [860, 360]);
    await until('the diamond', async () => (await items()) === before + 1);
    check(/shape-element-diamond/.test(await svg()), 'the export has no diamond');
    check(await caretOpen(), 'no caret in the new shape');
    check((await armed()) === 'select', `still ${await armed()} after placing`);
    const focus = await ask(`return document.activeElement ? document.activeElement.tagName : null;`);
    check(focus === 'TEXTAREA', `the keyboard is on ${focus}, not the caret's field`);
    await key(page, 'H', MOD.shift);
    await key(page, 'i');
    await settle();
    check((await svg()).includes('>Hi<'), 'the words typed into the new shape are not in it');
    diamond = await bounds();
    await escape();
    const after = await ask(`return { caret: m.velm_caret_open(), focus: document.activeElement ? document.activeElement.tagName : null, selected: m.velm_selection_count() };`);
    check(after.caret === false && after.focus !== 'TEXTAREA' && after.selected === 1, `after Escape: ${J(after)}`);
  });

  await step('undo and redo by key: ⌘Z takes the words, then the shape; ⇧⌘Z and ⌘Y bring both back', async () => {
    const before = await items();
    await key(page, 'z', COMMAND);
    await settle();
    check(!(await svg()).includes('>Hi<') && (await items()) === before, 'the first ⌘Z did not take only the words');
    await key(page, 'z', COMMAND);
    await until('the shape gone', async () => (await items()) === before - 1);
    await key(page, 'z', COMMAND | MOD.shift);
    await until('the shape back', async () => (await items()) === before);
    await key(page, 'y', COMMAND);
    await settle();
    check((await svg()).includes('>Hi<'), 'the words did not come back');
    check((await ask(`return m.velm_history_state();`)).split(' ')[1] === '0', 'something left to redo');
  });

  await step('shape keys: O arms the ellipse, R the rectangle, Escape disarms', async () => {
    await idle();
    const index = (label) => ask(`return JSON.parse(m.velm_shape_catalogue(16)).find((e) => e.label === ${J(label)}).index;`);
    await key(page, 'o');
    await settle();
    check((await armed()) === 'shape' && (await settings()).shape === (await index('Ellipse')), 'O did not arm the ellipse');
    await key(page, 'r');
    await settle();
    check((await armed()) === 'shape' && (await settings()).shape === (await index('Rectangle')), 'R did not arm the rectangle');
    await escape();
    check((await armed()) === 'select', 'Escape did not disarm');
  });

  // ── the sticky pack ────────────────────────────────────────────────────────
  let sticky = null;
  await step('sticky pack: two columns; a colour arms Sticky in it; a click places 199 × 228 and its words take keys', async () => {
    await press('Sticky note');
    await until('the sticky pack', async () => (await popover()).flyout === 'sticky');
    const chips = await ask(`return qa('.velm-tools-pop .velm-tools-chip').map((n) => ({ ...box(n), hex: n.dataset.hex }));`);
    check(chips.length >= 4, `${chips.length} colours`);
    check(new Set(chips.map((c) => Math.round(c.x))).size === 2, 'not two columns');
    await screenshot(page, 'sticky-pack');
    const pick = chips[2];
    await click(page, pick.cx, pick.cy);
    await settle();
    check(!(await popover()).shown, 'the pack stayed open');
    check((await armed()) === 'sticky' && (await settings()).sticky === pick.hex, 'not armed in that colour');
    const before = await items();
    await onCanvas(420, 600);
    await click(page, 420, 600);
    await until('the sticky', async () => (await items()) === before + 1);
    check(await caretOpen(), 'no caret in the new sticky');
    // ⌘Z mid-word: the words go, and the keyboard comes back to the board — the next tool
    // letter arms its tool rather than landing in an empty field.
    await key(page, 'a');
    await key(page, 'b');
    await key(page, 'z', COMMAND);
    await settle();
    check(!(await caretOpen()), 'the caret survived ⌘Z');
    await key(page, 'p');
    await settle();
    check((await armed()) === 'pen', `the letter after ⌘Z went to ${await armed()}`);
    // The ladder: the sticky's selection goes first, then the pen.
    await escape();
    check((await selected()) === 0 && (await armed()) === 'pen', 'the first Escape did not take the selection only');
    await escape();
    check((await armed()) === 'select', 'the second Escape did not disarm the pen');
    await selectAt(420, 600);
    const s = await summary();
    check(s.count === 1 && s.kinds[0] === 'sticky', `selected ${J(s.kinds)}`);
    check(Math.abs(s.bounds.w - 199) < 0.01 && Math.abs(s.bounds.h - 228) < 0.01, `size ${s.bounds.w} × ${s.bounds.h}`);
    check(s.fill && s.fill.value && s.fill.value.hex === pick.hex, `fill ${J(s.fill)}`);
    sticky = s.bounds;
  });

  // ── pen ────────────────────────────────────────────────────────────────────
  let ink = null;
  await step('pen picker: Tool, Width and Colour; Highlighter resets the width; picks keep it open', async () => {
    await idle();
    await press('Pen');
    await until('the pen picker', async () => (await popover()).flyout === 'pen');
    const look = await ask(`const p = q('.velm-tools-pop'); return {
      sections: qa('.velm-tools-section', p).map((n) => n.textContent),
      kinds: qa('.velm-tools-seg-btn', p).map((n) => n.textContent + ':' + n.getAttribute('aria-pressed')),
      widths: qa('.velm-tools-width', p).map((n) => n.dataset.width + ':' + n.getAttribute('aria-pressed')),
      chips: qa('.velm-tools-chip', p).length,
      pressed: qa('.velm-tools-chip[aria-pressed="true"]', p).map((n) => n.dataset.hex) };`);
    check(J(look.sections) === J(['Tool', 'Width', 'Colour']), `sections ${J(look.sections)}`);
    check(J(look.kinds) === J(['Pen:true', 'Marker:false', 'Highlighter:false']), `kinds ${J(look.kinds)}`);
    check(J(look.widths) === J(['2:false', '4:true', '8:false', '16:false', '28:false']), `widths ${J(look.widths)}`);
    check(look.chips === 24 && J(look.pressed) === J(['#1a1d1f']), `colours ${look.chips}, pressed ${J(look.pressed)}`);
    await screenshot(page, 'pen-picker');
    await segment('Highlighter');
    let pen = (await settings()).pen;
    check(pen.kind === 'highlighter' && pen.width === 24, `after Highlighter ${J(pen)}`);
    const width = await ask(`return box(q('.velm-tools-pop .velm-tools-width[data-width="16"]'));`);
    await click(page, width.cx, width.cy);
    await settle();
    const chip = await ask(`const n = qa('.velm-tools-pop .velm-tools-chip')[5]; return { ...box(n), hex: n.dataset.hex };`);
    await click(page, chip.cx, chip.cy);
    await settle();
    pen = (await settings()).pen;
    check(pen.width === 16 && pen.color === chip.hex, `after width and colour ${J(pen)}`);
    const still = await popover();
    check(still.shown && still.flyout === 'pen', 'a pick closed the pen picker');
    ink = chip.hex;
  });

  await step('pen stroke: a highlighter stroke in that colour at 40%, selected as on the desktop; the pen stays armed', async () => {
    const before = await items();
    await onCanvas(520, 470);
    await drag(page, [520, 470], [760, 470], { via: [640, 520], steps: 16 });
    await until('the stroke', async () => (await items()) === before + 1);
    check((await armed()) === 'pen', 'the pen disarmed');
    const drawn = (await svg()).toLowerCase();
    check(drawn.includes(ink.toLowerCase()) && drawn.includes('stroke-opacity="0.4"'), 'the export has no 40% stroke in that colour');
    const s = await summary();
    check(s.count === 1 && s.kinds[0] === 'ink', `the new stroke is not the selection: ${J(s.kinds)}`);
  });

  // ── eraser ─────────────────────────────────────────────────────────────────
  await step('eraser: mode, hint and size; a sweep cuts the stroke in two; one ⌘Z undoes the sweep', async () => {
    await press('Eraser');
    await until('the eraser picker', async () => (await popover()).flyout === 'eraser');
    const look = await ask(`const p = q('.velm-tools-pop'); return {
      sections: qa('.velm-tools-section', p).map((n) => n.textContent),
      modes: qa('.velm-tools-seg-btn', p).map((n) => n.textContent + ':' + n.getAttribute('aria-pressed')),
      hint: q('.velm-tools-hint', p) ? q('.velm-tools-hint', p).textContent : '',
      size: qa('.velm-tools-width[aria-pressed="true"]', p).map((n) => n.dataset.width) };`);
    check(J(look.sections) === J(['Erase', 'Size']), `sections ${J(look.sections)}`);
    check(J(look.modes) === J(['Strokes:true', 'Objects:false']), `modes ${J(look.modes)}`);
    check(look.hint.includes('⇧'), `hint ${look.hint}`);
    check(J(look.size) === J(['16']), `size ${J(look.size)} — the pen's width is the eraser's size`);
    await screenshot(page, 'eraser-picker');
    // Escape closes the picker, a second clears the stroke's selection (and its bar, which sits
    // over the line); the eraser stays armed — the ladder is drag, selection, tool.
    await escape();
    if ((await selected()) > 0) await escape();
    check((await selected()) === 0 && (await armed()) === 'eraser', 'Escape walked the ladder wrongly');
    const before = await items();
    // The link-card fill (VF2's `velm_link_fill`) is background work, so it waits while a sweep
    // holds the undo group — native's `busy_with_a_group` — and only then: an eraser that is
    // armed and not sweeping holds nothing. A fill naming no card writes nothing, so it can ask.
    const fill = () => ask(`return m.velm_link_fill(JSON.stringify([{ doc: '999999@1', url: 'https://example.com/' }]));`);
    check((await fill()) === '', 'a fill waited for an eraser that is only armed');
    await onCanvas(580, 440);
    await hover(page, 580, 440);
    await mouse(page, 'mousePressed', 580, 440, { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 16; i++) {
      await mouse(page, 'mouseMoved', 580, 440 + (120 * i) / 16, { buttons: 1 });
      await sleep(12);
    }
    await until('the cut, mid-sweep', async () => (await items()) === before + 1, { timeout: 4000 });
    check((await fill()) === 'busy', 'a fill ran inside the sweep, which would split it');
    await mouse(page, 'mouseReleased', 580, 560, { buttons: 0, clickCount: 1 });
    await until('the sweep closed', async () => (await fill()) === '', { timeout: 4000 });
    check((await armed()) === 'eraser', 'the eraser disarmed');
    await key(page, 'z', COMMAND);
    await until('the sweep undone in one step', async () => (await items()) === before, { timeout: 4000 });
    await key(page, 'z', COMMAND | MOD.shift);
    await until('the sweep redone', async () => (await items()) === before + 1, { timeout: 4000 });
    await key(page, 'z', COMMAND);
    await until('undone again', async () => (await items()) === before, { timeout: 4000 });
  });

  await step('eraser objects: takes the sticky whole, says so, one ⌘Z brings it back', async () => {
    if (!(await popover()).shown) {
      await press('Eraser');
      await until('the eraser picker', async () => (await popover()).flyout === 'eraser');
    }
    await segment('Objects');
    check((await settings()).eraser === 'objects', 'not in objects mode');
    check(/locked/.test(await ask(`return q('.velm-tools-pop .velm-tools-hint').textContent;`)), 'the hint did not follow the mode');
    const before = await items();
    const [x, y] = await centre(sticky);
    await onCanvas(x - 60, y);
    await drag(page, [x - 60, y], [x + 60, y], { steps: 10 });
    await until('the sticky erased', async () => (await items()) === before - 1, { timeout: 4000 });
    await until('the sentence', async () => (await notices()).includes('Erased 1 item'), { timeout: 4000 });
    await key(page, 'z', COMMAND);
    await until('the sticky back', async () => (await items()) === before, { timeout: 4000 });
    if (!(await popover()).shown) {
      await press('Eraser');
      await until('the eraser picker', async () => (await popover()).flyout === 'eraser');
    }
    await segment('Strokes');
    check((await settings()).eraser === 'strokes', 'not back to strokes');
    await idle();
  });

  // ── snapping ───────────────────────────────────────────────────────────────
  await step('canvas menu: Align objects (on) and Snap to grid (off) tick, toggle and persist', async () => {
    await onCanvas(1000, 660);
    await click(page, 1000, 660, { button: 'right' });
    await until('the menu', menuShown);
    const rows = await ask(`return qa('.velm-tools-menu .velm-tools-row').map((n) => [
      (n.querySelector('.velm-tools-row-label') || n).textContent, n.getAttribute('role'), n.getAttribute('aria-checked')]);`);
    const row = (label) => rows.find((r) => r[0] === label);
    check(J(row('Align objects')) === J(['Align objects', 'menuitemcheckbox', 'true']), `align ${J(row('Align objects'))}`);
    check(J(row('Snap to grid')) === J(['Snap to grid', 'menuitemcheckbox', 'false']), `grid ${J(row('Snap to grid'))}`);
    await screenshot(page, 'canvas-menu');
    const flip = async () => {
      const b = await ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => r.textContent.includes('Snap to grid')));`);
      await click(page, b.cx, b.cy);
      await settle();
    };
    await flip();
    check((await ask(`return m.velm_snap_settings();`)) === '1 1', 'the grid did not turn on');
    const stored = await ask(`return localStorage.getItem('velm.snapping');`);
    check(stored && JSON.parse(stored).grid === true, `not stored: ${stored}`);
    await click(page, 1000, 660, { button: 'right' });
    await until('the menu', menuShown);
    check((await ask(`return qa('.velm-tools-menu .velm-tools-row').find((r) => r.textContent.includes('Snap to grid')).getAttribute('aria-checked');`)) === 'true', 'no tick');
    await flip();
    check((await ask(`return m.velm_snap_settings();`)) === '1 0', 'the grid did not turn off');
  });

  await step('align objects: a move 3 px off lands flush with the sticky; with ⌘ held it stays 3 px off', async () => {
    const [x, y] = await centre(diamond);
    await selectAt(x, y);
    const start = await bounds();
    check(start, 'the diamond would not select');
    const dy = sticky.y + 3 - start.y;
    await drag(page, [x, y + 30], [x, y + 30 + dy], { steps: 12 });
    await settle();
    const flush = await bounds();
    check(Math.abs(flush.y - sticky.y) < 1e-6, `top ${flush.y}, the sticky's ${sticky.y}`);
    const [x2, y2] = await centre(flush);
    await drag(page, [x2, y2 + 30], [x2, y2 + 33], { steps: 6, modifiers: COMMAND });
    await settle();
    const free = await bounds();
    check(Math.abs(free.y - (sticky.y + 3)) < 1e-6, `with ⌘ the top is ${free.y}, the sticky's ${sticky.y}`);
    const [x3, y3] = await centre(free);
    await drag(page, [x3, y3 + 30], [x3, y3 + 28], { steps: 6 });
    await settle();
    diamond = await bounds();
    check(Math.abs(diamond.y - sticky.y) < 1e-6, 'not flush again');
    await escape();
  });

  await step('snap to grid: with alignment off, a move lands on the 20-unit grid drawn at 100%', async () => {
    await ask(`m.velm_set_snapping(false, true); return true;`);
    const [x, y] = await centre(sticky);
    await selectAt(x, y);
    await drag(page, [x, y], [x + 37, y + 23], { steps: 10 });
    await settle();
    const after = await bounds();
    const onGrid = (v) => Math.abs(v / 20 - Math.round(v / 20)) < 1e-6;
    check((onGrid(after.x) || onGrid(after.x + after.w)) && (onGrid(after.y) || onGrid(after.y + after.h)), `off the grid: ${J(after)}`);
    await ask(`m.velm_set_snapping(true, false); return true;`);
    sticky = after;
    await escape();
  });

  // ── connectors ─────────────────────────────────────────────────────────────
  await step('ports: hovering an item shows four, kept while the pointer is over the chrome', async () => {
    const [x, y] = await centre(sticky);
    await onCanvas(x, y);
    await hover(page, x, y);
    await until('the ports', async () => (await ask(`return m.velm_handle_report().split(' ')[4];`)) === '4');
    const hand = await ask(`return box(tool('Hand'));`);
    await hover(page, hand.cx, hand.cy);
    await settle();
    check((await ask(`return m.velm_handle_report().split(' ')[4];`)) === '4', 'the ports went over the chrome');
    await hover(page, x, y);
    await settle();
  });

  await step('port drag: a connector from the sticky\'s right port to the diamond, bound at both ends', async () => {
    const right = /right:([\d.]+):([\d.]+)/.exec(await ask(`return m.velm_port_points();`));
    check(right, 'no right port');
    const before = await items();
    await drag(page, [Number(right[1]), Number(right[2])], await centre(diamond), { steps: 16 });
    await until('the connector', async () => (await items()) === before + 1, { timeout: 4000 });
    await until('the sentence', async () => (await notices()).includes('Connected two items'), { timeout: 4000 });
    const s = await summary();
    check(s.count === 1 && s.kinds[0] === 'connector', `the new connector is not the selection: ${J(s.kinds)}`);
  });

  await step('connector end: dragged to bare board it comes free; ⌘Z binds it again', async () => {
    const end = /end:([\d.]+):([\d.]+)/.exec(await ask(`return m.velm_port_points();`));
    check(end, 'no end grip on the selected connector');
    const bound = await svg();
    await drag(page, [Number(end[1]), Number(end[2])], [1050, 680], { steps: 14 });
    await until('detached', async () => (await notices()).includes('Connector end detached'), { timeout: 4000 });
    check((await svg()) !== bound, 'the export did not change');
    await key(page, 'z', COMMAND);
    await settle();
    check((await svg()) === bound, 'one ⌘Z did not put the end back');
    await idle();
  });

  await step('connector tool: C arms it; a drag from one item to another binds both ends and disarms; ⌘Z takes it', async () => {
    await key(page, 'c');
    await settle();
    check((await armed()) === 'connector', 'C did not arm the connector');
    const before = await items();
    const said = (await notices()).filter((n) => n === 'Connected two items').length;
    const [ax, ay] = await toScreen(sticky.x + sticky.w / 2, sticky.y + sticky.h * 0.8);
    const [bx, by] = await toScreen(diamond.x + diamond.w / 2, diamond.y + diamond.h * 0.8);
    await onCanvas(ax, ay);
    await drag(page, [ax, ay], [bx, by], { steps: 16 });
    await until('the connector', async () => (await items()) === before + 1, { timeout: 4000 });
    await until('the sentence', async () => (await notices()).filter((n) => n === 'Connected two items').length === said + 1, { timeout: 4000 });
    check((await armed()) === 'select', 'the connector tool stayed armed');
    await key(page, 'z', COMMAND);
    await until('undone', async () => (await items()) === before, { timeout: 4000 });
    await idle();
  });

  // ── the board's keys ───────────────────────────────────────────────────────
  await step('keys: → nudges 1 and ⇧↓ 10, ⌘D duplicates, Delete deletes, ⇧⌘L / ⌥⌘L lock and unlock, ⌘A selects all', async () => {
    const [x, y] = await centre(sticky);
    await selectAt(x, y);
    const a = await bounds();
    await key(page, 'ArrowRight');
    await settle();
    check(Math.abs((await bounds()).x - (a.x + 1)) < 1e-6, '→ did not move 1');
    await key(page, 'ArrowDown', MOD.shift);
    await settle();
    const b = await bounds();
    check(Math.abs(b.y - (a.y + 10)) < 1e-6, '⇧↓ did not move 10');
    const count = await items();
    await key(page, 'd', COMMAND);
    await until('the duplicate', async () => (await items()) === count + 1);
    check((await selected()) === 1, 'the duplicate is not the selection');
    await key(page, 'Delete');
    await until('deleted', async () => (await items()) === count);
    const [x2, y2] = await centre(b);
    await selectAt(x2, y2);
    await key(page, 'l', COMMAND | MOD.shift);
    await settle();
    check((await summary()).locked_count === 1, 'not locked');
    await key(page, 'ArrowRight');
    await settle();
    check(Math.abs((await bounds()).x - b.x) < 1e-6, 'a locked item moved');
    await key(page, 'l', COMMAND | MOD.alt);
    await settle();
    check((await summary()).locked_count === 0, 'not unlocked');
    sticky = await bounds();
    await key(page, 'a', COMMAND);
    await settle();
    check((await selected()) === (await items()), `⌘A selected ${await selected()} of ${await items()}`);
    await escape();
    check((await selected()) === 0, 'Escape did not clear the selection');
  });

  await step('selection menu: every row with a chord prints it, Cut and Copy included', async () => {
    const [x, y] = await centre(sticky);
    await selectAt(x, y);
    await click(page, x, y, { button: 'right' });
    await until('the menu', menuShown);
    const rows = await ask(`return qa('.velm-tools-menu .velm-tools-row').map((n) => [
      (n.querySelector('.velm-tools-row-label') || n).textContent,
      n.querySelector('.velm-tools-row-key') ? n.querySelector('.velm-tools-row-key').textContent : '']);`);
    const chord = (label) => (rows.find((r) => r[0] === label) || [null, null])[1];
    for (const label of ['Cut', 'Copy', 'Duplicate', 'Delete', 'Bring to front', 'Send to back', 'Lock', 'Select all']) {
      check(chord(label), `${label} prints no chord: ${J(rows)}`);
    }
    await screenshot(page, 'selection-menu');
    await key(page, 'Escape');
    await settle();
    check(!(await menuShown()), 'the menu stayed open');
    await idle();
  });

  await step('selection menu: Copy and Cut fill the system clipboard as ⌘C does, so ⌘V pastes the items', async () => {
    await idle();
    // After `pictures.js`'s own listener, so it sees that listener's verdict; and what it put
    // on the clipboard, read off `setData` (a copy event's data cannot be read back).
    await ask(`window.__copies = [];
      window.__sets = {};
      window.__setData = DataTransfer.prototype.setData;
      DataTransfer.prototype.setData = function (type, value) {
        window.__sets[type] = value;
        return window.__setData.call(this, type, value);
      };
      window.__onCopy = (e) => {
        window.__copies.push({ prevented: e.defaultPrevented, target: e.target.tagName, text: window.__sets['text/plain'] || '',
          marker: window.__sets['application/x-velm'] || '' });
        window.__sets = {};
      };
      window.addEventListener('copy', window.__onCopy);
      return true;`);
    const paste = (copied) => ask(`const data = new DataTransfer();
      data.setData('text/plain', ${J(copied.text)});
      data.setData('application/x-velm', ${J(copied.marker)});
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      return true;`);
    const fromMenu = async (label) => {
      const [x, y] = await centre(sticky);
      await selectAt(x, y);
      await click(page, x, y, { button: 'right' });
      await until('the menu', menuShown);
      const row = await ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => (r.querySelector('.velm-tools-row-label') || r).textContent === ${J(label)}));`);
      check(row, `no ${label} row`);
      await click(page, row.cx, row.cy);
      await settle();
    };
    try {
      const before = await items();
      await fromMenu('Copy');
      let copies = await ask(`return window.__copies;`);
      // Taken by the board's copy (the marker is `pictures.js`'s), not by the caret's field.
      check(copies.length === 1 && copies[0].prevented && /^velm:/.test(copies[0].marker) && copies[0].target === 'BODY', `menu Copy: ${J(copies)}`);
      check((await items()) === before, 'Copy changed the board');
      await paste(copies[0]);
      await until('the pasted copy', async () => (await items()) === before + 1, { timeout: 4000 });
      await key(page, 'z', COMMAND);
      await until('the paste undone', async () => (await items()) === before, { timeout: 4000 });

      await fromMenu('Cut');
      copies = await ask(`return window.__copies;`);
      check(copies.length === 2 && copies[1].prevented && copies[1].marker === copies[0].marker && copies[1].text === copies[0].text, `menu Cut: ${J(copies)}`);
      await until('the sticky cut', async () => (await items()) === before - 1, { timeout: 4000 });
      await paste(copies[1]);
      await until('the cut sticky pasted', async () => (await items()) === before, { timeout: 4000 });
      await key(page, 'z', COMMAND);
      await until('the paste undone', async () => (await items()) === before - 1, { timeout: 4000 });
      await key(page, 'z', COMMAND);
      await until('the cut undone', async () => (await items()) === before, { timeout: 4000 });
    } finally {
      await ask(`window.removeEventListener('copy', window.__onCopy);
        if (window.__setData) DataTransfer.prototype.setData = window.__setData;
        return true;`);
    }
    await idle();
  });

  // ── More tools ─────────────────────────────────────────────────────────────
  await step('More tools: right of the palette at the button; Table arms and wears the button; placing disarms', async () => {
    const more = await press('More tools');
    const pop = await until('the list', async () => {
      const p = await popover();
      return p.shown ? p : false;
    });
    const palette = await ask(`return box(q('.velm-tools'));`);
    const rows = await ask(`return qa('.velm-tools-pop .velm-tools-row').map((n) => [n.textContent, Boolean(n.querySelector('svg'))]);`);
    check(Math.abs(pop.box.x - (palette.right + 8)) < 1.5, `list at x ${pop.box.x}`);
    check(Math.abs(pop.box.y - more.y) < 1.5 || pop.box.bottom >= 790, `list top ${pop.box.y}, button top ${more.y}`);
    check(rows.length === 5 && rows.every((r) => r[1]), `rows ${J(rows)}`);
    await screenshot(page, 'more-tools');
    const table = await ask(`return box(qa('.velm-tools-pop .velm-tools-row').find((r) => r.textContent.includes('Table')));`);
    await click(page, table.cx, table.cy);
    await settle();
    check((await armed()) === 'table', 'Table is not armed');
    const worn = await ask(`const b = tool('More tools'); return { pressed: b.getAttribute('aria-pressed'), title: b.title };`);
    check(worn.pressed === 'true' && /Table/.test(worn.title), `the More button ${J(worn)}`);
    const before = await items();
    await onCanvas(1000, 200);
    await click(page, 1000, 200);
    await until('the table', async () => (await items()) === before + 1);
    check((await armed()) === 'select', 'Table stayed armed');
    check((await ask(`return tool('More tools').getAttribute('aria-pressed');`)) !== 'true', 'the More button stayed pressed');
    await idle();
  });

  // ── the caret's blink ──────────────────────────────────────────────────────
  await step('caret: solid for half a second after a key, then a 1.06 s blink', async () => {
    const [x, y] = await centre(sticky);
    await onCanvas(x, y);
    await click(page, x, y, { count: 2 });
    await until('the caret', caretOpen, { timeout: 3000 });
    const [left, top] = await toScreen(sticky.x - 10, sticky.y - 10);
    const clip = { x: left, y: top, width: sticky.w + 20, height: sticky.h + 40, scale: 1 };
    await key(page, 'k');
    const typed = Date.now();
    const frames = [];
    while (Date.now() - typed < 3200) {
      const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png', clip }, page.sessionId);
      frames.push({ at: Date.now() - typed, image: await decode(new Blob([Buffer.from(data, 'base64')])) });
      await sleep(60);
    }
    // How many pixels differ from the first frame, which is taken inside the steady half-second.
    const { pixels: first, channels } = frames[0].image;
    const changed = frames.map((frame) => {
      const now = frame.image.pixels;
      let n = 0;
      for (let i = 0; i < first.length; i += channels) {
        if (first[i] !== now[i] || first[i + 1] !== now[i + 1] || first[i + 2] !== now[i + 2]) n += 1;
      }
      return [frame.at, n];
    });
    // The phase boundaries from the key: on until 0.5 + 0.53 s, off until 0.5 + 1.06 s, on
    // again — sampled clear of each boundary, since a screenshot is not instantaneous.
    const phase = (lo, hi) => changed.filter(([at]) => at > lo && at < hi).map(([, n]) => n);
    const on = [...phase(0, 900), ...phase(1700, 2000)];
    const off = [...phase(1200, 1450), ...phase(2250, 2500)];
    check(on.length > 0 && off.length > 0, `too few frames: ${J(changed)}`);
    check(on.every((n) => n === 0), `the caret changed while it should be steady: ${J(changed)}`);
    check(off.every((n) => n > 0), `the caret did not blink off: ${J(changed)}`);
    await escape();
    await idle();
  });

  await step('caret: words with no readable key — dictation\'s insertText and an input method\'s composition — land once', async () => {
    const [x, y] = await centre(sticky);
    await onCanvas(x, y);
    await click(page, x, y, { count: 2 });
    await until('the caret', caretOpen, { timeout: 3000 });
    const words = async () => {
      const csv = await ask(`return m.export_board('csv');`);
      return csv.split('\n').filter((line) => line.startsWith('sticky,')).map((line) => line.split(',').slice(6).join(',')).join('|');
    };
    // Where the double-click put the caret is the caret's business; what is checked is that
    // each insertion arrives whole, once, and nothing else does.
    const before = await words();
    await page.cdp.send('Input.insertText', { text: '42' }, page.sessionId);
    await settle();
    const dictated = await words();
    check(dictated.length === before.length + 2 && dictated.includes('42'), `after insertText: ${J(dictated)} (was ${J(before)})`);
    await page.cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 }, page.sessionId);
    await settle();
    check((await words()) === dictated, `a composition in progress reached the board: ${J(await words())}`);
    await page.cdp.send('Input.insertText', { text: '日' }, page.sessionId);
    await settle();
    const composed = await words();
    check(composed.length === dictated.length + 1 && composed.split('日').length === 2 && !composed.includes('ni'),
      `after the composition: ${J(composed)} (was ${J(dictated)})`);
    await key(page, 'z', COMMAND);
    await settle();
    check((await words()) === before, `⌘Z did not take the session's words: ${J(await words())}`);
    await idle();
  });

  // ── the widget drags (`crate::caret::gesture_*`, offered the pointer by `input.rs`) ──────
  //
  // On a board of their own, so the items above are not in the way: the camera opens there
  // at 100% about the origin, and each widget is placed by its own tool at a known spot.
  const placeWidget = async (label, x, y) => {
    await press('More tools');
    await until('the list', async () => (await popover()).shown);
    const row = await ask(`return box(qa('.velm-tools-pop .velm-tools-row').find((r) => r.textContent.includes(${J(label)})));`);
    check(row, `no ${label} row`);
    await click(page, row.cx, row.cy);
    await settle();
    await onCanvas(x, y);
    const before = await items();
    await click(page, x, y);
    await until(`the ${label}`, async () => (await items()) === before + 1);
    check((await selected()) === 1, `the new ${label} is not the selection`);
    return onScreen();
  };
  /** The lone selection's box on screen (CSS pixels at ratio 1), and in the world. */
  const onScreen = async () => {
    const b = await bounds();
    const [left, top] = await toScreen(b.x, b.y);
    const zoom = Number((await ask(`return m.camera_report();`)).split(' ')[0]);
    return { left, top, w: b.w * zoom, h: b.h * zoom, world: b };
  };
  const describe = () => ask(`return JSON.parse(m.velm_widget_describe());`);
  const gesture = async () => (await ask(`return m.velm_caret_report();`)).split(' ').pop();
  /** A press and `steps` moves with the button still down: a drag in flight. */
  const hold = async (from, to, steps = 12) => {
    await hover(page, from[0], from[1]);
    await mouse(page, 'mousePressed', from[0], from[1], { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      await mouse(page, 'mouseMoved', from[0] + (to[0] - from[0]) * i / steps, from[1] + (to[1] - from[1]) * i / steps, { buttons: 1 });
      await sleep(12);
    }
    await settle();
  };
  const letGo = async (at) => {
    await mouse(page, 'mouseReleased', at[0], at[1], { buttons: 0, clickCount: 1 });
    await settle();
  };

  await step('kanban: a card dragged into another column lands there, outlined while held; one ⌘Z puts it back', async () => {
    const fresh = await (await fetch(`${base}api/v1/boards`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'Widgets',
    })).json();
    await navigate(page, `${base}index.html?board=${fresh.id}&debug=1&theme=light`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('the palette', () => ask(`return Boolean(tool('Shape'));`));
    await sleep(300);
    // The template: To do (3 cards), Doing (2 of a limit of 2), Done (1), at 720 × 420.
    const k = await placeWidget('Kanban', 700, 300);
    const columns = async () => (await describe()).columns.map((c) => c.cards.map((card) => card.label));
    const start = await columns();
    check(J(start) === J([['Measure the atlas', 'Cull by band', 'Fold the branches'], ['Shape the labels', 'Route the connectors'], ['Pin the breakdown']]),
      `the template's cards ${J(start)}`);
    // The second card of the first column, and the empty body of the third column.
    const card = [k.left + k.w * 0.17, k.top + k.h * 0.47];
    const done = [k.left + k.w * 0.83, k.top + k.h * 0.6];
    await hold(card, done);
    check((await gesture()) === 'card', `no card drag in flight: ${await gesture()}`);
    await screenshot(page, 'kanban-card-drag');
    await letGo(done);
    const moved = await columns();
    check(J(moved) === J([['Measure the atlas', 'Fold the branches'], ['Shape the labels', 'Route the connectors'], ['Pin the breakdown', 'Cull by band']]),
      `after the drop ${J(moved)}`);
    check((await gesture()) === '-', 'the drag outlived its release');
    const b = await bounds();
    check(b.x === k.world.x && b.y === k.world.y, `the kanban itself moved: ${J(b)} from ${J(k.world)}`);
    check((await selected()) === 1, 'the kanban lost the selection');
    await key(page, 'z', COMMAND);
    await settle();
    check(J(await columns()) === J(start), `⌘Z left ${J(await columns())}`);
  });

  await step('kanban: Escape mid-drag puts the card back and keeps the board selected; a press off the cards still moves it', async () => {
    const k = await onScreen();
    const counts = async () => (await describe()).columns.map((c) => c.cards.length);
    const card = [k.left + k.w * 0.17, k.top + k.h * 0.3];
    const doing = [k.left + k.w * 0.5, k.top + k.h * 0.75];
    await hold(card, doing);
    check((await gesture()) === 'card', 'no card drag in flight');
    await key(page, 'Escape');
    await settle();
    check((await gesture()) === '-', 'Escape left the drag running');
    check((await selected()) === 1, 'Escape dropped the selection with a drag to put back');
    await letGo(doing);
    check(J(await counts()) === J([3, 2, 1]), `a cancelled drag wrote ${J(await counts())}`);
    // The title strip is no card: a press there is the item's own, and moves it.
    const strip = [k.left + k.w * 0.5, k.top + 12];
    await drag(page, strip, [strip[0] + 40, strip[1] + 20]);
    await settle();
    const b = await bounds();
    check(Math.abs(b.x - (k.world.x + 40)) < 1e-6 && Math.abs(b.y - (k.world.y + 20)) < 1e-6, `the kanban did not move: ${J(b)}`);
    await key(page, 'z', COMMAND);
    await settle();
    await key(page, 'Delete');
    await until('the kanban gone', async () => (await items()) === 0);
  });

  await step('table: a column rule takes from its neighbour (the width kept), a row rule grows its row; one ⌘Z each', async () => {
    // The template: 3 × 3, a header row, 480 wide; its empty rows lay out 33.68 units tall.
    const t = await placeWidget('Table', 700, 300);
    const sizes = async () => {
      const out = [];
      for (const col of [0, 1, 2]) {
        out.push(await ask(`m.velm_widget_focus(JSON.stringify({ part: { cell: [0, ${col}] } }));
          const d = JSON.parse(m.velm_widget_describe()); return [d.cell.column.fixed, d.cell.row_size.fixed];`));
      }
      return out;
    };
    const flexible = J([[null, null], [null, null], [null, null]]);
    check(J(await sizes()) === flexible, `the template is not flexible: ${J(await sizes())}`);
    // The first interior column rule, a third of the way across: 60 to the right.
    const rule = [t.left + t.w / 3, t.top + 20];
    await hold(rule, [rule[0] + 60, rule[1]]);
    check((await gesture()) === 'rule', `no rule drag in flight: ${await gesture()}`);
    await screenshot(page, 'table-rule-drag');
    await letGo([rule[0] + 60, rule[1]]);
    const widened = await sizes();
    check(widened[0][0] === 220 && widened[1][0] === 100 && widened[2][0] === null, `column widths ${J(widened)}`);
    check((await bounds()).w === t.world.w, 'the table changed its width');
    // The first row rule, 30 down.
    const row = [t.left + t.w * 0.15, t.top + 33.68];
    await drag(page, row, [row[0], row[1] + 30]);
    await settle();
    const grown = await sizes();
    check(Math.abs(grown[0][1] - 63.68) < 0.5, `row height ${J(grown)}`);
    await key(page, 'z', COMMAND);
    await settle();
    check((await sizes())[0][1] === null, 'the first ⌘Z did not take the row');
    await key(page, 'z', COMMAND);
    await settle();
    check(J(await sizes()) === flexible, `the second ⌘Z left ${J(await sizes())}`);
    check((await selected()) === 1, 'the table lost the selection');
  });

  await step('zoom readout: in CSS pixels at a 2x density, and Zoom to 100% means Miro\'s 100%', async () => {
    const readout = () => ask(`return q('.velm-chrome-zoom').textContent;`);
    const camera = async () => (await ask(`return m.camera_report();`)).split(' ').map(Number);
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false }, page.sessionId);
    try {
      await until('the 2x canvas', async () => {
        const [device, , , css] = await camera();
        return Math.abs(device - css * 2) < 1e-3;
      });
      // Two steps out, so the readout has something to say and the preset something to do.
      const out = await ask(`return box(q('.velm-chrome-view [aria-label="Zoom out"]'));`);
      check(out, 'no Zoom out button');
      await click(page, out.cx, out.cy);
      await click(page, out.cx, out.cy);
      await settle();
      const [device0, , , css] = await camera();
      check(Math.abs(css - 0.64) < 1e-3 && Math.abs(device0 - 1.28) < 1e-3, `two steps out: ${device0} device, ${css} CSS`);
      // `chrome.js`'s `percent`: a whole number from 10% up.
      await until('the readout', async () => (await readout()) === `${Math.round(css * 100)}%`);
      const zoom = await ask(`return box(q('.velm-chrome-zoom'));`);
      await click(page, zoom.cx, zoom.cy);
      const preset = await until('the zoom menu', () => ask(`return box(qa('.velm-chrome-menu-row').find((r) => r.textContent.includes('Zoom to 100%')));`));
      await click(page, preset.cx, preset.cy);
      await until('100%', async () => (await readout()) === '100%');
      const [device, , , after] = await camera();
      check(Math.abs(after - 1) < 1e-3 && Math.abs(device - 2) < 1e-3, `Zoom to 100% gave ${device} device, ${after} CSS`);
    } finally {
      await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, page.sessionId);
    }
  });

  await step('cursor: the arrow over items, a grip names its direction, a drag says what it does, the tool what a press makes', async () => {
    const fresh = await (await fetch(`${base}api/v1/boards`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'Cursors',
    })).json();
    await navigate(page, `${base}index.html?board=${fresh.id}&debug=1&theme=light`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('the palette', () => ask(`return Boolean(tool('Shape'));`));
    await sleep(300);
    const shape = () => ask(`return getComputedStyle(q('#canvas')).cursor;`);
    const wears = (want, what) => until(`${what} (${want})`, async () => (await shape()) === want, { timeout: 2000 });
    const at = async (x, y) => {
      await hover(page, x - 1, y);
      await hover(page, x, y);
    };
    await at(640, 400);
    await wears('default', 'the arrow on an empty board');

    // A sticky, placed, its words left; it stays the selection.
    await key(page, 'n');
    await wears('crosshair', 'a create tool armed');
    await onCanvas(640, 400);
    await click(page, 640, 400);
    await settle();
    if (await caretOpen()) {
      await key(page, 'Escape');
      await settle();
    }
    check((await selected()) === 1, 'the new sticky is not the selection');
    const [cx, cy] = await centre(await bounds());
    await at(cx, cy);
    await wears('default', 'the arrow over an item, as on the desktop');

    // Each grip names its direction; rotate is a hand.
    const ratio = await ask(`return devicePixelRatio;`);
    const grips = Object.fromEntries((await ask(`return m.velm_handle_points();`)).split(' ').map((entry) => {
      const [name, x, y] = entry.split(':');
      return [name, [Number(x) / ratio, Number(y) / ratio]];
    }));
    for (const [name, want] of [['Right', 'ew-resize'], ['Bottom', 'ns-resize'], ['TopLeft', 'nwse-resize'], ['TopRight', 'nesw-resize'], ['Rotate', 'grab']]) {
      check(grips[name], `no ${name} grip in ${J(Object.keys(grips))}`);
      await at(...grips[name]);
      await wears(want, `the ${name} grip`);
    }
    // Held, a resize keeps its arrow rather than turning into the move it is made of.
    await mouse(page, 'mousePressed', grips.Right[0], grips.Right[1], { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 6; i++) await mouse(page, 'mouseMoved', grips.Right[0] + i * 5, grips.Right[1], { buttons: 1 });
    await wears('ew-resize', 'a resize in flight');
    await mouse(page, 'mouseReleased', grips.Right[0] + 30, grips.Right[1], { buttons: 0, clickCount: 1 });
    await key(page, 'z', COMMAND);
    await settle();

    // A move says move while it is moving, and the arrow comes back with the button.
    await mouse(page, 'mousePressed', cx, cy, { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 6; i++) await mouse(page, 'mouseMoved', cx + i * 5, cy, { buttons: 1 });
    await wears('move', 'a move in flight');
    await mouse(page, 'mouseReleased', cx + 30, cy, { buttons: 0, clickCount: 1 });
    await wears('default', 'the arrow after the move');
    await key(page, 'z', COMMAND);
    await settle();

    // A marquee from empty board is a crosshair.
    await onCanvas(200, 600);
    await mouse(page, 'mousePressed', 200, 600, { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 6; i++) await mouse(page, 'mouseMoved', 200 + i * 8, 600 - i * 8, { buttons: 1 });
    await wears('crosshair', 'a marquee in flight');
    await mouse(page, 'mouseReleased', 248, 552, { buttons: 0, clickCount: 1 });

    // Hand: an open hand, and a closed one while the board is held.
    await key(page, 'h');
    await at(200, 600);
    await wears('grab', 'the Hand armed');
    await mouse(page, 'mousePressed', 200, 600, { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 6; i++) await mouse(page, 'mouseMoved', 200 + i * 6, 600, { buttons: 1 });
    await wears('grabbing', 'a pan in flight');
    await mouse(page, 'mouseReleased', 236, 600, { buttons: 0, clickCount: 1 });
    await wears('grab', 'the Hand after the pan');
    await key(page, 'v');
    await wears('default', 'Select armed again');

    // A table's interior rule is a grip of its own: it says which way it resizes.
    const t = await placeWidget('Table', 700, 300);
    await at(t.left + t.w / 3, t.top + 20);
    await wears('col-resize', 'a column rule under the pointer');
    await at(t.left + t.w * 0.15, t.top + 33.68);
    await wears('row-resize', 'a row rule under the pointer');
    await at(t.left + t.w * 0.5, t.top + 50);
    await wears('default', 'the arrow inside a cell');
    await idle();
  });

  await step('menu download rows (no Export dialog on the page): "Exported" only once a host saved it; a failure says why', async () => {
    await idle();
    // The rows `tools.js` falls back to when `export.js` is not on the page, with a stand-in
    // host (`viewer.js` under `files: "host"`) and a catcher for download links.
    await ask(`
      window.__door = window.velmExport;
      window.velmExport = undefined;
      window.__save = { mode: 'handed', asked: [], downloads: [] };
      window.__saveHost = (event) => {
        const save = window.__save;
        if (save.mode === 'handed') return;
        save.asked.push(event.detail.name + ' ' + event.detail.type);
        event.preventDefault();
        event.detail.saving = save.mode === 'saved' ? Promise.resolve(true)
          : save.mode === 'cancelled' ? Promise.resolve(false)
          : Promise.reject(new Error('The disk is full.'));
      };
      window.__saveCatch = (event) => {
        const link = event.target && event.target.closest ? event.target.closest('a[download]') : null;
        if (!link) return;
        event.preventDefault();
        window.__save.downloads.push(link.download);
      };
      window.addEventListener('velm:save-file', window.__saveHost);
      document.addEventListener('click', window.__saveCatch, true);
      return true;`);
    // Under `?debug=1` the raw message line is what shows (no toast): read what was written
    // there and in what tone. `status.js`'s toast is covered by `io.e2e.mjs`.
    const said = () => ask(`const n = document.getElementById('velm-status'); return { text: n.textContent, tone: n.dataset.velmTone || '' };`);
    const download = async (mode) => {
      await ask(`window.__save.mode = ${J(mode)}; const n = document.getElementById('velm-status'); n.textContent = ''; delete n.dataset.velmTone; return true;`);
      await onCanvas(1000, 660);
      await click(page, 1000, 660, { button: 'right' });
      await until('the menu', menuShown);
      const row = await ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => r.textContent.includes('Download as spreadsheet')));`);
      check(row, 'no Download as spreadsheet row');
      await click(page, row.cx, row.cy);
      await sleep(500);
      return said();
    };
    try {
      let now = await download('handed');
      check(J(await ask(`return window.__save.downloads;`)) === J(['board.csv']), 'no download link');
      check(!now.text, `a download is not claimed: ${J(now)}`);
      now = await download('cancelled');
      check(!now.text, `a cancel says nothing: ${J(now)}`);
      now = await download('saved');
      check(now.text === 'Exported board.csv.' && !now.tone, `saved: ${J(now)}`);
      now = await download('failed');
      check(now.text === 'Could not save board.csv: The disk is full.' && now.tone === 'error', `failed: ${J(now)}`);
      now = await download('saved');
      check(now.text === 'Exported board.csv.' && !now.tone, `the failure's tone stuck: ${J(now)}`);
      const asked = await ask(`return window.__save.asked;`);
      check(asked.length === 4 && asked.every((a) => a === 'board.csv text/csv;charset=utf-8'), `the host was asked: ${J(asked)}`);
    } finally {
      await ask(`
        window.velmExport = window.__door;
        window.removeEventListener('velm:save-file', window.__saveHost);
        document.removeEventListener('click', window.__saveCatch, true);
        return true;`);
    }
  });

  await step('hooks for other modules: a view-island toggle, a zoom-menu row, canvas-menu extras and the snapping event', async () => {
    await idle();
    await ask(`
      const chrome = await import('/chrome.js');
      const { ICONS } = await import('/icons.js');
      // Beside the real ones (board-extras.js's minimap at order 10, arrange.js's Zoom to
      // selection), under names of their own.
      window.__viewBefore = q('.velm-chrome-view-extras').childElementCount;
      window.__mini = { on: false, runs: 0 };
      window.__offView = chrome.addViewAction({ id: 'test-toggle', label: 'Test toggle', icon: ICONS.minimap, hint: 'T',
        order: 20, run: () => { window.__mini.on = !window.__mini.on; window.__mini.runs += 1; }, pressed: () => window.__mini.on });
      window.__zoom = { available: 'Select a test region first', runs: 0 };
      window.__offZoom = chrome.addZoomAction({ id: 'test-zoom-region', label: 'Zoom to test region', hint: 'R',
        run: () => { window.__zoom.runs += 1; }, available: () => window.__zoom.available });
      return true;`);
    try {
      // The toggle: at the island's start, after the minimap (order 20 to its 10), a rule after
      // the last of them, as the Mac's minimap button.
      const island = await ask(`
        const mini = q('.velm-chrome-view [data-action="test-toggle"]');
        const real = q('.velm-chrome-view [data-action="minimap"]');
        const out = q('.velm-chrome-view [aria-label="Zoom out"]');
        const rule = mini && mini.nextElementSibling;
        return { mini: box(mini), out: box(out), real: real ? box(real) : null, rule: rule ? rule.className : null, pressed: mini && mini.getAttribute('aria-pressed'),
          title: mini && mini.title, label: mini && mini.getAttribute('aria-label'), disabled: mini && mini.disabled,
          ground: mini && getComputedStyle(mini).backgroundColor };`);
      check(island.mini && island.out && island.mini.right <= island.out.x, `not before the zoom: ${J(island)}`);
      check(!island.real || island.real.right <= island.mini.x, `order 20 is not after the minimap's 10: ${J(island)}`);
      check(island.rule === 'velm-chrome-rule', `no rule after it: ${J(island)}`);
      check(island.pressed === 'false' && island.title === 'Test toggle (T)' && island.label === 'Test toggle' && !island.disabled, J(island));
      await click(page, island.mini.cx, island.mini.cy);
      const on = await until('pressed', () => ask(`const n = q('[data-action="test-toggle"]');
        return n.getAttribute('aria-pressed') === 'true' ? { runs: window.__mini.runs, ground: getComputedStyle(n).backgroundColor } : null;`));
      check(on.runs === 1, `ran ${on.runs} times`);
      await mouse(page, 'mouseMoved', 1000, 660);
      await screenshot(page, 'view-island-toggle');
      const ground = await ask(`return getComputedStyle(q('[data-action="test-toggle"]')).backgroundColor;`);
      check(ground !== island.ground, `the pressed look is the plain one: ${ground}`);
      // Flipped some other way (a key, the palette): shown on the next frames.
      await ask(`window.__mini.on = false; return true;`);
      await until('released by the frame poll', () => ask(`return q('[data-action="test-toggle"]').getAttribute('aria-pressed') === 'false';`), { timeout: 2000 });

      // The zoom menu: the row after Zoom to fit, greyed with the reason, then run.
      const zoomRows = async () => {
        const readout = await ask(`return box(q('.velm-chrome-zoom'));`);
        await click(page, readout.cx, readout.cy);
        return until('the zoom menu', () => ask(`const rows = qa('.velm-chrome-menu .velm-chrome-menu-row');
          return rows.length ? rows.map((n) => ({ label: n.querySelector('.velm-chrome-menu-label').textContent, disabled: n.disabled, title: n.title, b: box(n) })) : null;`));
      };
      let rows = await zoomRows();
      const fitAt = rows.findIndex((r) => r.label === 'Zoom to fit');
      const testAt = rows.findIndex((r) => r.label === 'Zoom to test region');
      check(fitAt >= 0 && testAt > fitAt, `not after fit: ${J(rows.map((r) => r.label))}`);
      check(rows[testAt].disabled && rows[testAt].title === 'Select a test region first', `not greyed with why: ${J(rows[testAt])}`);
      await key(page, 'Escape');
      await ask(`window.__zoom.available = true; return true;`);
      rows = await zoomRows();
      const row = rows.find((r) => r.label === 'Zoom to test region');
      check(!row.disabled && !row.title, `still greyed: ${J(row)}`);
      await click(page, row.b.cx, row.b.cy);
      await until('the row ran', () => ask(`return window.__zoom.runs === 1 && q('.velm-chrome-menu').hidden;`), { timeout: 2000 });

      // Taken back out: no button, no rule, no row.
      await ask(`window.__offView(); window.__offZoom(); return true;`);
      check(await ask(`return !q('[data-action="test-toggle"]') && q('.velm-chrome-view-extras').childElementCount === window.__viewBefore;`), 'the toggle stayed');
      rows = await zoomRows();
      check(!rows.some((r) => r.label === 'Zoom to test region'), 'the row stayed');
      await key(page, 'Escape');

      // tools.js: rows carry their key, and another module's rows go in before the menu is placed.
      await ask(`window.velmMenuExtras = (menu, target, model, api) => {
        window.__extras = { target, keys: [...menu.querySelectorAll('.velm-tools-row')].map((n) => n.dataset.row), close: typeof api.close };
        const extra = document.createElement('button');
        extra.type = 'button';
        extra.className = 'velm-tools-row';
        extra.textContent = 'Extra row';
        menu.append(extra);
      }; return true;`);
      await onCanvas(1000, 660);
      await click(page, 1000, 660, { button: 'right' });
      await until('the menu', menuShown);
      const extras = await ask(`const menu = q('.velm-tools-menu'); const extra = qa('.velm-tools-menu .velm-tools-row').find((n) => n.textContent === 'Extra row');
        return { ...window.__extras, extra: box(extra), menu: box(menu), inner: innerHeight };`);
      check(extras.target === 'canvas' && extras.close === 'function', J(extras));
      check(extras.keys.includes('paste') && extras.keys.includes('selectAll') && extras.keys.includes('snapToGrid'), `row keys: ${J(extras.keys)}`);
      check(extras.extra && extras.extra.bottom <= extras.menu.bottom && extras.menu.bottom <= extras.inner, `the extra row is outside the placed menu: ${J(extras)}`);

      // Snapping changed from the menu is announced, with both switches as now set.
      await ask(`window.__snaps = []; window.__onSnap = (e) => window.__snaps.push(e.detail); window.addEventListener('velm:snapping', window.__onSnap); return true;`);
      const grid = await ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => r.textContent.includes('Snap to grid')));`);
      const before = await ask(`return m.velm_snap_settings();`);
      await click(page, grid.cx, grid.cy);
      await settle();
      await click(page, 1000, 660, { button: 'right' });
      await until('the menu', menuShown);
      const again = await ask(`return box(qa('.velm-tools-menu .velm-tools-row').find((r) => r.textContent.includes('Snap to grid')));`);
      await click(page, again.cx, again.cy);
      await settle();
      const snaps = await ask(`return window.__snaps;`);
      const [align, gridOn] = before.split(' ').map((v) => v === '1');
      check(J(snaps) === J([{ align, grid: !gridOn }, { align, grid: gridOn }]), `events ${J(snaps)} from ${before}`);
      check((await ask(`return m.velm_snap_settings();`)) === before, 'not back where it was');
    } finally {
      await ask(`
        if (window.__offView) window.__offView();
        if (window.__offZoom) window.__offZoom();
        delete window.velmMenuExtras;
        if (window.__onSnap) window.removeEventListener('velm:snapping', window.__onSnap);
        return true;`);
    }
  });

  await step('a dialog owns the keyboard: Escape closes Export without leaving the board; Delete and tool letters there do nothing', async () => {
    await idle();
    const where = () => ask(`return location.pathname + location.search;`);
    const at = await where();
    const dialogs = () => ask(`return qa('dialog[open]').length;`);
    const openExport = async () => {
      const name = await ask(`return box(q('.velm-chrome-name'));`);
      check(name, 'no board title');
      await click(page, name.cx, name.cy);
      const row = await until('the Board menu', () => ask(`return box(qa('.velm-chrome-menu-row').find((r) => r.textContent.includes('Export')));`));
      await click(page, row.cx, row.cy);
      await until('the Export dialog', async () => (await dialogs()) === 1);
      // A button in the dialog has the focus, as after a Tab — the case that leaked.
      check(await ask(`const b = qa('dialog[open] button').find((n) => n.textContent === 'Cancel'); b.focus(); return document.activeElement === b;`), 'Cancel would not take focus');
    };
    // An idle board: Escape is the dialog's, not chrome.js's way back to the library.
    await openExport();
    await key(page, 'Escape');
    await until('the dialog closed', async () => (await dialogs()) === 0);
    await sleep(300);
    check((await where()) === at, `Escape on the dialog left the board for ${await where()}`);
    // With a selection: Delete and a tool letter in the dialog reach nothing behind it.
    await key(page, 'a', COMMAND);
    await until('everything selected', async () => (await selected()) > 0);
    const count = await items();
    const chosen = await selected();
    await openExport();
    await key(page, 'Delete');
    await key(page, 'n');
    await sleep(200);
    check((await items()) === count && (await selected()) === chosen, 'Delete in the dialog deleted the selection under it');
    check((await armed()) === 'select', 'a letter typed in the dialog armed a tool');
    await key(page, 'Escape');
    await until('the dialog closed', async () => (await dialogs()) === 0);
    check((await selected()) === chosen, 'the Escape that closed the dialog also dropped the selection');
    await idle();
  });

  // ── dark ───────────────────────────────────────────────────────────────────
  await step('dark: every picker, the More list and the canvas menu open in the dark theme', async () => {
    await navigate(page, `${base}index.html?board=${board}&debug=1&theme=dark`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('the palette', () => ask(`return Boolean(tool('Shape'));`));
    check((await ask(`return document.documentElement.dataset.velmTheme;`)) === 'dark', 'not dark');
    for (const [label, name] of [['Shape', 'shape'], ['Pen', 'pen'], ['Eraser', 'eraser'], ['Sticky note', 'sticky'], ['More tools', 'more']]) {
      await press(label);
      await until(`the ${name} popover`, async () => (await popover()).shown);
      await screenshot(page, `dark-${name}`);
      await key(page, 'Escape');
      await settle();
      if ((await armed()) !== 'select') await escape();
    }
    await onCanvas(1000, 660);
    await click(page, 1000, 660, { button: 'right' });
    await until('the menu', menuShown);
    await screenshot(page, 'dark-canvas-menu');
    await key(page, 'Escape');
  });

  await step('dark: a mind map\'s branches and words, Miro\'s near-black, are lifted until they read on the dark canvas', async () => {
    const fresh = await (await fetch(`${base}api/v1/boards`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'Dark widgets',
    })).json();
    await navigate(page, `${base}index.html?board=${fresh.id}&debug=1&theme=dark`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('the palette', () => ask(`return Boolean(tool('Shape'));`));
    await sleep(300);
    const map = await placeWidget('Mind map', 640, 400);
    await escape();
    await sleep(300);
    const clip = { x: map.left, y: map.top, width: map.w, height: map.h, scale: 1 };
    const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png', clip }, page.sessionId);
    const { pixels, channels } = await decode(new Blob([Buffer.from(data, 'base64')]));
    // Light ink on the dark ground. Unlifted, the branches and words are #1A1D1F on #1A1A1A
    // and nothing in the box is brighter than the grid's dots.
    let light = 0;
    for (let i = 0; i < pixels.length; i += channels) {
      if (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2] > 140) light += 1;
    }
    await screenshot(page, 'dark-mindmap');
    check(light > 400, `only ${light} light pixels in the mind map: its ink is not legible on the dark canvas`);
  });

  // ── QA-4 in the widgets ────────────────────────────────────────────────────
  await step('every script in every widget: Arabic, Japanese and emoji in a table, a kanban card, a mind-map node and a chart; Thai in the chart alone', async () => {
    // Fonts come only from a sidecar velmd: this step's board is on one of its own.
    const sidecarData = path.join(temp, 'fonts-data');
    fs.mkdirSync(sidecarData);
    const sidecar = await startVelmd(sidecarData, { sidecar: true });
    const route = await fetch(`${sidecar.base}api/v1/fonts?chars=${encodeURIComponent('ก')}`, { headers: sidecar.headers });
    check(route.status === 200, `the sidecar's font list answered ${route.status}: build velmd again`);
    const fresh = await (await fetch(`${sidecar.base}api/v1/boards`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', ...sidecar.headers },
      body: 'Every script',
    })).json();
    await navigate(page, `${sidecar.base}index.html?board=${fresh.id}&token=${sidecar.token}&debug=1&theme=light`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('the palette', () => ask(`return Boolean(tool('Shape'));`));
    await until('the font loop', () => ask(`const r = velmReports.fonts(); return r.mounted && r.live && !r.off;`), { timeout: 15000 });
    await sleep(300);
    const words = 'مرحبا 東京へようこそ 🍎';
    const edit = async (op) => {
      const said = await ask(`return m.velm_widget_edit(${J(J(op))});`);
      check(said === '', `${op.op}: ${said}`);
    };
    // Far apart at 50%, so each lands on bare board.
    await ask(`m.zoom_by(0.5); return true;`);
    await settle();
    await placeWidget('Table', 260, 180);
    await edit({ op: 'cell_text', row: 1, col: 0, text: words });
    await placeWidget('Kanban board', 760, 180);
    const kanban = await describe();
    await edit({ op: 'rename_card', card: kanban.columns[0].cards[0].id, label: words });
    await placeWidget('Mind map', 260, 520);
    const map = await describe();
    await edit({ op: 'rename_node', node: map.focus, text: words });
    await placeWidget('Chart', 760, 520);
    for (const [index, name] of ['مرحبا', '東京へようこそ', '🍎'].entries()) await edit({ op: 'category_name', index, name });
    // A script nothing else on the board has: only the chart's measurement can ask for it.
    await edit({ op: 'add_category', name: 'กราฟ' });
    await escape();
    await ask(`m.fit_board(); return true;`);
    await settle();

    // Every widget laid out, none of its measured labels short of a glyph — the chart's Thai
    // included, which nothing draws — and every drawn block whole; the loop idle with faces in.
    const reports = () => ask(`return { widgets: JSON.parse(m.velm_widget_font_report()), drawn: JSON.parse(m.velm_font_report()), fonts: velmReports.fonts() };`);
    const whole = (label) => until(label, async () => {
      const now = await reports();
      const kinds = ['table', 'kanban', 'mindmap', 'chart'];
      const laid = kinds.every((k) => now.widgets[k].widgets === 1 && now.widgets[k].labels > 0);
      const measured = kinds.every((k) => now.widgets[k].missing === 0);
      const idle = now.fonts.out === 0 && now.fonts.queued === 0 && now.fonts.loaded.length > 0;
      return laid && measured && idle && now.drawn.blocks > 0 && now.drawn.missing === 0 ? now : null;
    }, { timeout: 90000 }).catch(async (error) => {
      throw new Error(`${error.message} — ${J(await reports())}`);
    });
    const done = await whole('every widget measured and drawn with its faces');
    const faces = done.fonts.loaded.map((face) => face.family);
    check(faces.length >= 4, `four scripts, yet only the faces ${J(faces)}`);
    check(new Set(done.fonts.loaded.map((face) => face.id)).size === faces.length, `a face was fetched twice: ${J(faces)}`);
    console.log(`     faces: ${faces.join(', ')}; ${J(done.widgets)}`);
    await screenshot(page, 'every-script-widgets');

    // The same board in a fresh dark tab: asked for again, from nothing, and whole again.
    await navigate(page, `${sidecar.base}index.html?board=${fresh.id}&token=${sidecar.token}&debug=1&theme=dark`);
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await whole('the dark tab measured and drawn with its faces');
    await screenshot(page, 'every-script-widgets-dark');
  });
}

async function main() {
  const data = path.join(temp, 'data');
  fs.mkdirSync(data);
  const velmd = await startVelmd(data);
  const made = await (await fetch(`${velmd.base}api/v1/boards`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'Tools',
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
