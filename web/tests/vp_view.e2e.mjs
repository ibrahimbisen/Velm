#!/usr/bin/env node
// VP-VIEW's rows of `docs/embed/qa-velm.md` in a real browser, against a real velmd: the
// command palette, the minimap, the start view, presentation mode, the settings (with *Fetch
// link previews* honoured by velmd), the shortcut sheet, *About* and *Documentation* — on a
// board page with no host, and in a host page that frames the library as Open Bot Code does.
//
//   node web/tests/vp_view.e2e.mjs [--velmd <path>] [--chrome <path>] [--dist web/dist] [--keep]
//                                  [--only standalone|hosted]
//
// Needs a built bundle (`scripts/build-web.sh`), a built velmd (`cargo build -p velmd`) and a
// Chrome with WebGPU (headless works). Only Node's own modules: Chrome is driven over the
// DevTools protocol with Node's WebSocket. Keys and clicks are real input
// (`Input.dispatchKeyEvent` / `dispatchMouseEvent`, `keyDown` never `rawKeyDown`), so the
// page's own listeners run in their own order; what happened is read back from the wasm
// module's reports, velmd's API and the DOM.
//
// ⚠ It never touches a real Velm folder: velmd's data folders and Chrome's profile are made
// under the system's temporary directory and removed at the end (`--keep` keeps them, with
// the screenshots, and prints where).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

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
    console.error(`vp_view.e2e: ${what} is not at ${file}.`);
    process.exit(2);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'velm-vp-view-e2e-'));
const children = new Set();
const servers = new Set();
const shots = [];
const pages = [];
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

const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;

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

// ── velmd ────────────────────────────────────────────────────────────────────

function cleanEnv() {
  const env = { ...process.env };
  delete env.VELMD_TOKEN;
  return env;
}

function spawnVelmd(argv, env) {
  const child = spawn(args.velmd, argv, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  child.log = '';
  child.stderr.on('data', (chunk) => {
    child.log += chunk;
  });
  child.on('exit', () => children.delete(child));
  return child;
}

/** velmd serving the bundle itself on loopback with no token: the standalone page. */
async function startStandalone(dataDir) {
  const port = await freePort();
  const child = spawnVelmd(['serve', '--data-dir', dataDir, '--port', String(port), '--web', args.dist], cleanEnv());
  child.stdout.resume();
  const base = `http://127.0.0.1:${port}/`;
  await until('the standalone velmd', async () => (await fetch(`${base}api/v1/health`)).ok, { timeout: 30000 });
  return { child, token: null, base };
}

/** velmd as Open Bot Code runs it: a sidecar on a random port, with a token. */
async function startSidecar(dataDir, appOrigin) {
  const token = randomBytes(32).toString('hex');
  const argv = ['serve', '--sidecar', '--data-dir', dataDir, '--port', '0', '--app-origin', appOrigin];
  const child = spawnVelmd(argv, { ...cleanEnv(), VELMD_TOKEN: token });
  const ready = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`velmd said nothing in 30 s\n${child.log}`)), 30000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let value;
        try {
          value = JSON.parse(line);
        } catch {
          continue;
        }
        if (value.velmd === 'ready') {
          clearTimeout(timer);
          resolve(value);
        } else if (value.velmd === 'error') {
          clearTimeout(timer);
          reject(new Error(`velmd: ${value.code}: ${value.message}`));
        }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`velmd exited (${code}) before it was ready\n${child.log}`));
    });
  });
  return { child, token, base: `${ready.url}/` };
}

function apiClient(server) {
  return async function api(method, route, body, contentType = 'application/json') {
    const headers = {};
    if (server.token) headers.authorization = `Bearer ${server.token}`;
    if (body !== undefined) headers['content-type'] = contentType;
    const response = await fetch(new URL(route, server.base), {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : J(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
}

// ── a web page for a link card, and the host page ───────────────────────────

/** A solid-colour RGBA PNG, `size` pixels square: a real picture for velmd to fetch and store. */
function solidPng(size, [r, g, b]) {
  const chunk = (kind, data) => {
    const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b, 255]).flat())]);
  const pixels = zlib.deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', pixels),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * A page on 127.0.0.1 for velmd's link-preview route to read — a title, a blurb, a picture and
 * an icon, so a card it fills lacks nothing — and `hits`, every path asked.
 */
async function serveLinkPage() {
  const hits = [];
  const picture = solidPng(64, [0, 124, 247]);
  const icon = solidPng(16, [242, 92, 84]);
  let base = '';
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://host.invalid');
    hits.push(pathname);
    if (pathname.startsWith('/page')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><html><head><meta charset="utf-8"><title>VP-VIEW link check</title>
<meta property="og:title" content="VP-VIEW link check">
<meta property="og:description" content="A page the VP-VIEW e2e test serves for velmd to read.">
<meta property="og:image" content="${base}picture.png">
<link rel="icon" sizes="16x16" href="${base}icon.png">
</head><body>VP-VIEW</body></html>`);
    } else if (pathname === '/picture.png' || pathname === '/icon.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(pathname === '/icon.png' ? icon : picture);
    } else {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not here\n');
    }
  });
  servers.add(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/`;
  return { base, hits };
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * The host's half of the protocol: frame the library, answer every hello with the init (which
 * says `settings: "host"` when the fragment asks), keep every message, and let the test send
 * any message — what Open Bot Code's Velm tab does, without Electron.
 */
const HOST_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>vp-view host</title>
<link rel="icon" href="data:,">
<style>html,body{margin:0;height:100%;background:#1a1a1a}iframe{border:0;display:block;width:100%;height:100%}</style>
<iframe id="velm" allow="webgpu; clipboard-read; clipboard-write; fullscreen"></iframe>
<script>
  const config = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  const frame = document.getElementById('velm');
  window.hostLog = [];
  window.hostInit = { apiBase: config.apiBase, token: config.token, theme: 'light', settings: config.settings };
  window.hostSend = (type, fields = {}) =>
    frame.contentWindow.postMessage({ ...fields, type, protocol: 1 }, location.origin);
  addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.protocol !== 1) return;
    hostLog.push(data);
    if (data.type === 'velm:hello') hostSend('velm:init', hostInit);
  });
  frame.src = '/velm/boards.html?embed=1&debug=1';
</script>`;

function serveStatic() {
  const root = path.resolve(args.dist);
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://host.invalid');
    if (url.pathname === '/host.html') {
      response.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' });
      response.end(HOST_PAGE);
      return;
    }
    if (!url.pathname.startsWith('/velm/')) {
      response.writeHead(404);
      response.end();
      return;
    }
    const file = path.resolve(root, decodeURIComponent(url.pathname.slice('/velm/'.length)) || 'index.html');
    if (!file.startsWith(root + path.sep)) {
      response.writeHead(403);
      response.end();
      return;
    }
    fs.readFile(file, (error, body) => {
      if (error) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(body);
    });
  });
  servers.add(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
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
      // Bounded, so a page that stops answering fails its step instead of holding the lock.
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
  const page = { cdp, sessionId, targetId, exceptions: [], console: [], contexts: new Map() };
  cdp.listeners.add((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.executionContextCreated') {
      const context = message.params.context;
      if (context.auxData && context.auxData.isDefault) page.contexts.set(context.auxData.frameId, context.id);
    } else if (message.method === 'Runtime.executionContextDestroyed') {
      for (const [frame, id] of page.contexts) if (id === message.params.executionContextId) page.contexts.delete(frame);
    } else if (message.method === 'Runtime.executionContextsCleared') {
      page.contexts.clear();
    } else if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      page.exceptions.push(`${details.exception?.description || details.text} (${details.url || ''}:${details.lineNumber})`);
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      page.console.push(message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
    }
  });
  pages.push(page);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await resize(page, 1280, 800);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
  return page;
}

async function resize(page, width, height) {
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, page.sessionId);
}

async function navigate(page, url = null) {
  await page.cdp.send('Runtime.evaluate', { expression: 'window.__vpStale = true' }, page.sessionId);
  if (url) await page.cdp.send('Page.navigate', { url }, page.sessionId);
  else await page.cdp.send('Page.reload', { ignoreCache: true }, page.sessionId);
  await until('the new page', async () => {
    const answer = await page.cdp.send(
      'Runtime.evaluate',
      { expression: "!window.__vpStale && document.readyState === 'complete'", returnByValue: true },
      page.sessionId,
    );
    return answer.result && answer.result.value === true;
  }, { timeout: 30000 });
}

/**
 * Runs `body` (statements; `return` a JSON value) in the top page — or, with `contextId`, in a
 * board tab's frame (`frameContext`). DevTools evaluates past the pages' CSP, which forbids
 * `eval`, so a frame's own module is reached here and not through `frame.contentWindow.eval`.
 * Helpers: `velmWindow()` (the framed library in a host, else the page itself), `velmDoc()`,
 * `tabFrame(id)`, `board()` (this page's window), `mod()` (this page's own wasm module — an ES
 * module is one instance per URL, so it is the instance `viewer.js` booted), `q`, `qa`, `box`,
 * `shown`, `said()` (what this page's status line has said since it was watched).
 */
async function js(page, body, contextId = undefined) {
  const expression = `(async () => {
    const velmWindow = () => { const frame = document.getElementById('velm'); return frame ? frame.contentWindow : window; };
    const velmDoc = () => velmWindow().document;
    const tabFrame = (id) => [...velmDoc().querySelectorAll('iframe.velm-tab-frame')].find((f) => new URL(f.src).searchParams.get('board') === id) || null;
    const board = () => window;
    const mod = () => import(new URL('vellum_web.js', location.href).href);
    const page = (file) => import(new URL(file, location.href).href);
    const q = (s, root = document) => root.querySelector(s);
    const qa = (s, root = document) => [...root.querySelectorAll(s)];
    const box = (n) => {
      if (!n) return null;
      const r = n.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2, right: r.right, bottom: r.bottom };
    };
    const shown = (n) => Boolean(n) && !n.hidden && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
    const said = () => (window.__vpSaid || []).slice();
    ${body}
  })()`;
  const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true };
  if (contextId !== undefined) params.contextId = contextId;
  const answer = await page.cdp.send('Runtime.evaluate', params, page.sessionId);
  if (answer.exceptionDetails) {
    throw new Error(`in the page: ${answer.exceptionDetails.exception?.description || answer.exceptionDetails.text}`);
  }
  return answer.result.value;
}

/** The default execution context of the board tab framed for `boardId`, or a throw. */
async function frameContext(page, boardId) {
  const { frameTree } = await page.cdp.send('Page.getFrameTree', {}, page.sessionId);
  const walk = (node) => {
    const url = node.frame.url || '';
    try {
      if (new URL(url).searchParams.get('board') === boardId && node.frame.parentId) return node.frame.id;
    } catch {
      /* about:blank */
    }
    for (const child of node.childFrames || []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  const frameId = walk(frameTree);
  const contextId = frameId ? page.contexts.get(frameId) : undefined;
  if (contextId === undefined) throw new Error(`no frame for board ${boardId}`);
  return contextId;
}

// ── real input ───────────────────────────────────────────────────────────────

const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
/** The page's chord modifier: ⌘ on a Mac, Ctrl elsewhere — as `commands.js` reads it. */
const COMMAND = process.platform === 'darwin' ? MOD.meta : MOD.ctrl;

const NAMED = {
  Escape: [27, 'Escape'],
  Enter: [13, 'Enter', '\r'],
  ArrowRight: [39, 'ArrowRight'],
  ArrowLeft: [37, 'ArrowLeft'],
  ArrowDown: [40, 'ArrowDown'],
  ArrowUp: [38, 'ArrowUp'],
  Home: [36, 'Home'],
  End: [35, 'End'],
  ' ': [32, 'Space', ' '],
  ',': [188, 'Comma', ','],
};

/** One key, down and up. A key that types carries its text only when no chord modifier is held. */
async function key(page, k, modifiers = 0) {
  let vk;
  let code;
  let text;
  let name = k;
  if (NAMED[k]) [vk, code, text] = NAMED[k];
  else if (/^[a-z]$/i.test(k)) {
    vk = k.toUpperCase().charCodeAt(0);
    code = `Key${k.toUpperCase()}`;
    name = modifiers & MOD.shift ? k.toUpperCase() : k.toLowerCase();
    text = name;
  } else if (/^[0-9]$/.test(k)) {
    vk = k.charCodeAt(0);
    code = `Digit${k}`;
    text = k;
  } else {
    throw new Error(`no key ${k}`);
  }
  if (modifiers & (MOD.meta | MOD.ctrl | MOD.alt)) text = undefined;
  const base = { key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await page.cdp.send(
    'Input.dispatchKeyEvent',
    { type: 'keyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) },
    page.sessionId,
  );
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, page.sessionId);
}

async function type(page, words) {
  for (const letter of words) await key(page, letter);
}

async function mouse(page, kind, x, y, { button = 'left', buttons = 0, clickCount = 0, modifiers = 0 } = {}) {
  await page.cdp.send('Input.dispatchMouseEvent', { type: kind, x, y, button, buttons, clickCount, modifiers }, page.sessionId);
}

async function click(page, x, y) {
  await mouse(page, 'mouseMoved', x, y, { button: 'none' });
  await mouse(page, 'mousePressed', x, y, { buttons: 1, clickCount: 1 });
  await mouse(page, 'mouseReleased', x, y, { buttons: 0, clickCount: 1 });
}

async function drag(page, from, to, steps = 12) {
  await mouse(page, 'mouseMoved', from[0], from[1], { button: 'none' });
  await mouse(page, 'mousePressed', from[0], from[1], { buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await mouse(page, 'mouseMoved', from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, { buttons: 1 });
    await sleep(12);
  }
  await mouse(page, 'mouseReleased', to[0], to[1], { buttons: 0, clickCount: 1 });
}

async function screenshot(page, name) {
  const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
  const file = path.join(temp, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  shots.push(file);
}

// ── shared checks ────────────────────────────────────────────────────────────

/** Keep what a board page's status line says, from now on. */
const WATCH_STATUS = `
  if (!window.__vpSaid) {
    window.__vpSaid = [];
    const line = document.getElementById('velm-status');
    new MutationObserver(() => window.__vpSaid.push(line.textContent)).observe(line, { childList: true, characterData: true, subtree: true });
  }
  return true;`;

/** The camera, from `velm_camera_now`: `{ zoom (device), cx, cy, css }`. */
const CAMERA = `const m = await mod(); const [zoom, cx, cy, css] = m.velm_camera_now().split(' ').map(Number); return { zoom, cx, cy, css };`;

/** Run a command from the palette the way a person does: ⌘K, its words, Enter. */
async function viaPalette(page, words) {
  await key(page, 'k', COMMAND);
  await until('the palette', () => js(page, `return shown(q('dialog.velm-palette'));`), { timeout: 5000 });
  await type(page, words);
  const top = await js(page, `const row = q('.velm-palette-row[aria-selected="true"]'); return row ? row.dataset.command : null;`);
  await key(page, 'Enter');
  await until('the palette to close', () => js(page, `return !q('dialog.velm-palette');`), { timeout: 5000 });
  return top;
}

// ── standalone: a board page with no host ────────────────────────────────────

async function standaloneRun(cdp) {
  const data = path.join(temp, 'standalone');
  fs.mkdirSync(data);
  const velmd = await startStandalone(data);
  const api = apiClient(velmd);
  const deck = await api('POST', '/api/v1/boards', 'Deck', 'text/plain');
  const page = await openPage(cdp);
  const ask = (body) => js(page, body);
  const boardUrl = (id, extra = '') => `${velmd.base}index.html?board=${encodeURIComponent(id)}&debug=1&theme=light${extra}`;
  const boot = async (id, extra = '') => {
    await navigate(page, boardUrl(id, extra));
    await until('boot', () => ask(`const s = window.velmReports && velmReports.boot(); return Boolean(s) && s.state === 'ready';`), { timeout: 60000 });
    await until('board-extras', () => ask(`return Boolean(window.velmExtras);`), { timeout: 10000 });
    await ask(WATCH_STATUS);
  };
  const camera = () => ask(CAMERA);

  await step('standalone: the board boots with the extras mounted', async () => {
    await boot(deck.id);
    const gpu = await ask(`if (!navigator.gpu) return 'no navigator.gpu'; return (await navigator.gpu.requestAdapter()) ? 'an adapter' : 'no adapter';`);
    console.log(`     WebGPU here: ${gpu}`);
    const version = await ask(`const m = await mod(); return m.velm_version();`);
    check(/^\d+\.\d+\.\d+/.test(version), `velm_version ${version}`);
  });

  // ── Commands… ─────────────────────────────────────────────────────────────
  await step('palette: ⌘K opens it on the field, every command listed, keys shown, greyed rows say why', async () => {
    await key(page, 'k', COMMAND);
    await until('the palette', () => ask(`return shown(q('dialog.velm-palette'));`));
    const look = await ask(`
      const rows = qa('.velm-palette-row');
      const row = (id) => rows.find((n) => n.dataset.command === id);
      const text = (n, s) => (n && n.querySelector(s) ? n.querySelector(s).textContent : null);
      return {
        focus: document.activeElement === q('.velm-palette-field'),
        placeholder: q('.velm-palette-field').placeholder,
        count: rows.length,
        firstEnabled: rows.findIndex((n) => !n.hasAttribute('aria-disabled')),
        lastEnabled: rows.map((n) => !n.hasAttribute('aria-disabled')).lastIndexOf(true),
        firstDisabled: rows.findIndex((n) => n.hasAttribute('aria-disabled')),
        paletteKey: text(row('CommandPalette'), '.velm-palette-key'),
        paletteTrail: text(row('CommandPalette'), '.velm-palette-trail'),
        group: text(row('Group'), '.velm-palette-why'),
        translucency: text(row('ToggleTranslucency'), '.velm-palette-why'),
        undo: text(row('Undo'), '.velm-palette-why'),
        selected: (q('.velm-palette-row[aria-selected="true"]') || {}).dataset?.command ?? null,
      };`);
    check(look.focus, 'the field does not have the keyboard');
    check(look.placeholder === 'Type a command', `placeholder ${look.placeholder}`);
    check(look.count === 60, `${look.count} rows`);
    check(look.firstDisabled > look.lastEnabled || look.firstDisabled === -1, `enabled rows are not first: ${J(look)}`);
    check(look.paletteKey === (COMMAND === MOD.meta ? '⌘K' : 'Ctrl+K'), `Commands… key ${look.paletteKey}`);
    check(look.paletteTrail === 'Edit', `Commands… trail ${look.paletteTrail}`);
    check(look.group === 'Select at least two items', `Group says ${look.group}`);
    check(/translucency/.test(look.translucency || ''), `Translucent chrome says ${look.translucency}`);
    check(look.undo === 'Nothing to undo yet', `Undo says ${look.undo}`);
    await screenshot(page, 'palette-open');
  });

  await step('palette: typed words filter as the desktop does; ↓ moves over runnable rows; a typo still finds; ⌘K closes', async () => {
    await type(page, 'zoom');
    const zoom = await ask(`return qa('.velm-palette-row').map((n) => n.dataset.command);`);
    check(J(zoom) === J(['ZoomIn', 'ZoomOut', 'ZoomToFit', 'ZoomActualSize', 'ZoomToSelection']), `"zoom" lists ${J(zoom)}`);
    const before = await ask(`return q('.velm-palette-row[aria-selected="true"]').dataset.command;`);
    await key(page, 'ArrowDown');
    const after = await ask(`return q('.velm-palette-row[aria-selected="true"]').dataset.command;`);
    check(before === 'ZoomIn' && after === 'ZoomOut', `highlight ${before} → ${after}`);
    for (let i = 0; i < 4; i++) await key(page, 'ArrowDown');
    const wrapped = await ask(`return q('.velm-palette-row[aria-selected="true"]').dataset.command;`);
    check(wrapped === 'ZoomOut', `ZoomToSelection is greyed, so four downs wrap to ZoomOut: ${wrapped}`);
    await ask(`const f = q('.velm-palette-field'); f.value = ''; f.dispatchEvent(new Event('input')); return true;`);
    await type(page, 'prsntation');
    const typo = await ask(`return qa('.velm-palette-row').map((n) => n.dataset.command)[0];`);
    check(typo === 'PresentationMode', `a typo finds ${typo}`);
    await ask(`const f = q('.velm-palette-field'); f.value = ''; f.dispatchEvent(new Event('input')); return true;`);
    await type(page, 'qqqzzz');
    check((await ask(`return q('.velm-palette-empty') ? q('.velm-palette-empty').textContent : null;`)) === 'No command by that name', 'no empty state');
    await key(page, 'k', COMMAND);
    await until('closed by ⌘K', () => ask(`return !q('dialog.velm-palette');`));
    await key(page, 'k', COMMAND);
    await until('open again', () => ask(`return shown(q('dialog.velm-palette'));`));
    await key(page, 'Escape');
    await until('closed by Escape', () => ask(`return !q('dialog.velm-palette');`));
    check((await ask(`return velmReports.boot().state;`)) === 'ready', 'Escape left the board');
  });

  await step('palette: Enter runs the row — Zoom in steps the camera by 1.25', async () => {
    const was = await camera();
    const ran = await viaPalette(page, 'zoom in');
    check(ran === 'ZoomIn', `ran ${ran}`);
    const now = await until('zoomed', async () => {
      const c = await camera();
      return near(c.zoom, was.zoom * 1.25, 1e-6) ? c : false;
    });
    check(near(now.cx, was.cx, 1e-3) && near(now.cy, was.cy, 1e-3), 'the centre moved');
  });

  await step('palette: Import from Miro… runs on a board this page can edit — the import panel opens', async () => {
    const ran = await viaPalette(page, 'import from miro');
    check(ran === 'ImportFromMiro', `ran ${ran}`);
    const title = await until('the import panel', () => ask(`const d = q('dialog.velm-io-dialog[open]');
      return d && q('.velm-io-title', d) ? q('.velm-io-title', d).textContent : false;`), { timeout: 5000 });
    check(title === 'Import from Miro', `opened ${title}`);
    await key(page, 'Escape');
    await until('closed', () => ask(`return !q('dialog.velm-io-dialog[open]');`));
  });

  // ── Presentation mode ────────────────────────────────────────────────────
  await step('presentation: a board with no frames says how to make one, and does not present', async () => {
    await key(page, 'p', COMMAND | MOD.shift);
    await until('the sentence', () => ask(`return said().some((s) => /frame tool \\(F\\)/.test(s));`), { timeout: 5000 });
    check(!(await ask(`return document.documentElement.hasAttribute('data-velm-presenting');`)), 'presenting anyway');
  });

  let frames = null;
  await step('presentation: two frames drawn with the frame tool are the deck, in board order', async () => {
    for (const [from, to] of [[[160, 160], [460, 360]], [[700, 420], [1100, 700]]]) {
      check(await ask(`const m = await mod(); return m.set_tool('frame');`), 'no frame tool');
      await drag(page, from, to);
      await sleep(200);
      // A frame opens its title for typing, as the desktop's does; closed the way a click away does.
      await ask(`const m = await mod(); if (m.velm_caret_open()) m.velm_caret_commit(); m.velm_clear_selection(); return true;`);
    }
    frames = await until('two frames', async () => {
      const text = await ask(`const m = await mod(); return m.velm_present_deck();`);
      const parsed = text.startsWith('[') ? JSON.parse(text) : [];
      return parsed.length === 2 ? parsed : false;
    });
    await ask(`const m = await mod(); m.velm_clear_selection(); return true;`);
  });

  await step('presentation: ⇧⌘P presents slide 1 fitted, the islands hidden; → ← Home End step without wrapping; Esc leaves', async () => {
    check(frames, 'no frames');
    // A page with no host asks for full screen from the key press. Whether headless Chrome grants
    // it is the browser's business; that the page asks, once, is checked.
    await ask(`const root = document.documentElement; const real = root.requestFullscreen.bind(root);
      window.__fullscreen = { enabled: document.fullscreenEnabled, calls: 0, outcome: null };
      root.requestFullscreen = (...args) => {
        window.__fullscreen.calls += 1;
        window.__fullscreen.activation = navigator.userActivation ? navigator.userActivation.isActive : null;
        return real(...args).then((value) => { window.__fullscreen.outcome = 'granted'; return value; },
          (error) => { window.__fullscreen.outcome = 'refused: ' + (error && error.message); throw error; });
      };
      return true;`);
    await key(page, 'p', COMMAND | MOD.shift);
    await until('presenting', () => ask(`return document.documentElement.hasAttribute('data-velm-presenting') && shown(q('dialog.velm-present'));`));
    const counter = () => ask(`return q('.velm-present-count').textContent;`);
    const centredOn = async (slide) => {
      const [x, y, w, h] = frames[slide].rect;
      return until(`slide ${slide + 1} fitted`, async () => {
        const c = await camera();
        return near(c.cx, x + w / 2, 0.5) && near(c.cy, y + h / 2, 0.5) ? c : false;
      }, { timeout: 4000 });
    };
    await until('1 / 2', async () => (await counter()) === '1 / 2');
    const one = await centredOn(0);
    // Fitted: the frame fills the view along one side (less the margin).
    const [, , w1, h1] = frames[0].rect;
    const fill = Math.max((w1 * one.css) / 1280, (h1 * one.css) / 800);
    check(fill > 0.85 && fill <= 1.0001, `slide 1 fills ${fill.toFixed(3)} of the view`);
    const hidden = await ask(`return { tools: q('.velm-tools') ? getComputedStyle(q('.velm-tools')).visibility : 'none', canvas: getComputedStyle(q('#canvas')).visibility };`);
    check(hidden.tools !== 'visible' && hidden.canvas === 'visible', `while presenting: ${J(hidden)}`);
    const asked = await until('the full-screen request settled', () => ask(`const f = window.__fullscreen; return f.calls === 0 || f.outcome ? f : false;`), { timeout: 3000 });
    check(asked.enabled ? asked.calls === 1 : asked.calls === 0, `full screen asked for ${J(asked)}`);
    const fullscreen = await ask(`return Boolean(document.fullscreenElement);`);
    check(fullscreen === (asked.outcome === 'granted'), `full screen ${fullscreen} after ${J(asked)}`);
    console.log(`     full screen while presenting: ${J(asked)}, in full screen: ${fullscreen}`);
    await screenshot(page, 'presenting-slide-1');
    await key(page, 'ArrowRight');
    await until('2 / 2', async () => (await counter()) === '2 / 2');
    await centredOn(1);
    await key(page, 'ArrowRight');
    await sleep(150);
    check((await counter()) === '2 / 2', 'stepped past the last slide');
    await key(page, 'ArrowLeft');
    await until('1 / 2 again', async () => (await counter()) === '1 / 2');
    await key(page, 'End');
    await until('End: 2 / 2', async () => (await counter()) === '2 / 2');
    await key(page, 'Home');
    await until('Home: 1 / 2', async () => (await counter()) === '1 / 2');
    await key(page, ' ');
    await until('Space: 2 / 2', async () => (await counter()) === '2 / 2');
    await key(page, 'Escape');
    await until('left', () => ask(`return !document.documentElement.hasAttribute('data-velm-presenting') && !q('dialog.velm-present');`));
    check((await ask(`return velmReports.boot().state;`)) === 'ready', 'Escape left the board, not just the presentation');
    await until('out of full screen', async () => !(await ask(`return Boolean(document.fullscreenElement);`)), { timeout: 3000 });
    // ⇧⌘P toggles: on, then off from inside the presentation.
    await key(page, 'p', COMMAND | MOD.shift);
    await until('presenting again', () => ask(`return document.documentElement.hasAttribute('data-velm-presenting');`));
    await key(page, 'p', COMMAND | MOD.shift);
    await until('left by ⇧⌘P', () => ask(`return !document.documentElement.hasAttribute('data-velm-presenting');`));
  });

  // ── Minimap ──────────────────────────────────────────────────────────────
  await step('minimap: ⌥⌘M shows it bottom-right, pressed on the view island, kept by velmd', async () => {
    check(!(await ask(`return shown(q('.velm-minimap'));`)), 'shown before it was asked for');
    await key(page, 'm', COMMAND | MOD.alt);
    await until('the minimap', () => ask(`return shown(q('.velm-minimap'));`));
    const look = await ask(`const b = box(q('.velm-minimap')); const btn = q('[data-action="minimap"]');
      return { b, pressed: btn ? btn.getAttribute('aria-pressed') : null, first: btn ? btn === btn.parentElement.firstElementChild : false };`);
    check(near(look.b.w, 200, 1) && near(look.b.h, 132, 1), `size ${J(look.b)}`);
    check(look.b.right > 1280 - 40 && look.b.bottom < 800 - 20, `placed at ${J(look.b)}`);
    check(look.pressed === 'true', `island button ${look.pressed}`);
    await until('kept by velmd', async () => (await api('GET', '/api/v1/preferences')).minimap === true);
    await screenshot(page, 'minimap');
  });

  await step('minimap: a press moves the view there, a drag follows, the zoom is kept', async () => {
    await ask(`const m = await mod(); m.fit_board(); return true;`);
    await sleep(200);
    const view = await until('the map view', async () => {
      const text = await ask(`const m = await mod(); return m.velm_minimap_view(200, 132);`);
      return text.startsWith('{') ? JSON.parse(text) : false;
    });
    const [x0, y0, x1, y1] = view.content;
    const scale = Math.min((200 - 12) / (x1 - x0), (132 - 12) / (y1 - y0));
    const offset = [(200 - (x1 - x0) * scale) / 2, (132 - (y1 - y0) * scale) / 2];
    const toMap = (x, y) => [offset[0] + (x - x0) * scale, offset[1] + (y - y0) * scale];
    const map = await ask(`return box(q('.velm-minimap'));`);
    const before = await camera();
    const [fx, fy, fw, fh] = frames[0].rect;
    const target = toMap(fx + fw / 2, fy + fh / 2);
    await click(page, map.x + target[0], map.y + target[1]);
    const moved = await until('centred on frame 1', async () => {
      const c = await camera();
      return near(c.cx, fx + fw / 2, 2 / scale) && near(c.cy, fy + fh / 2, 2 / scale) ? c : false;
    }, { timeout: 4000 });
    check(near(moved.zoom, before.zoom, 1e-9), 'the press changed the zoom');
    const [gx, gy, gw, gh] = frames[1].rect;
    const end = toMap(gx + gw / 2, gy + gh / 2);
    await drag(page, [map.x + target[0], map.y + target[1]], [map.x + end[0], map.y + end[1]], 10);
    await until('dragged onto frame 2', async () => {
      const c = await camera();
      return near(c.cx, gx + gw / 2, 2 / scale) && near(c.cy, gy + gh / 2, 2 / scale);
    }, { timeout: 4000 });
    check(!(await ask(`return Boolean(q('dialog[open]'));`)), 'a dialog opened');
  });

  await step('minimap: hidden in a window too small for it, back when there is room; the island button hides it', async () => {
    await resize(page, 480, 700);
    await until('hidden when narrow', () => ask(`return !shown(q('.velm-minimap'));`));
    check((await ask(`return velmExtras.minimap();`)).shown === true, 'the choice was forgotten');
    await resize(page, 1280, 800);
    await until('back', () => ask(`return shown(q('.velm-minimap'));`));
    const button = await ask(`return box(q('[data-action="minimap"]'));`);
    await click(page, button.cx, button.cy);
    await until('hidden by its button', () => ask(`return !shown(q('.velm-minimap')) && q('[data-action="minimap"]').getAttribute('aria-pressed') === 'false';`));
    await until('kept off by velmd', async () => (await api('GET', '/api/v1/preferences')).minimap === false);
  });

  // ── Start view ───────────────────────────────────────────────────────────
  await step('start view: Set start view here keeps this camera in velmd; Go to start view comes back to it', async () => {
    const set = await ask(`const m = await mod(); return m.velm_camera_set(300, 250, 1.5);`);
    check(set === 'ok', `camera_set ${set}`);
    const here = await camera();
    check(near(here.cx, 300, 1e-6) && near(here.zoom, 1.5, 1e-9), `camera ${J(here)}`);
    await viaPalette(page, 'set start');
    await until('"Start view set"', () => ask(`return said().includes('Start view set');`), { timeout: 5000 });
    const stored = await api('GET', `/api/v1/boards/${encodeURIComponent(deck.id)}/start-view`);
    check(J(stored.camera.map((v) => Math.round(v * 1000) / 1000)) === J([300, 250, 1.5]), `stored ${J(stored)}`);
    await ask(`const m = await mod(); m.fit_board(); m.zoom_by(0.5); return true;`);
    await sleep(100);
    check(!near((await camera()).cx, 300, 1), 'the camera did not move away');
    await viaPalette(page, 'go to start');
    await until('back at the start view', async () => {
      const c = await camera();
      return near(c.cx, 300, 1e-3) && near(c.cy, 250, 1e-3) && near(c.zoom, 1.5, 1e-6);
    }, { timeout: 4000 });
  });

  await step('start view: the board opens at it, an address that names a place wins, and the Board menu has both rows', async () => {
    await ask(`const m = await mod(); m.fit_board(); return true;`);
    await sleep(1500); // the camera is not an edit; nothing to flush, but let the page settle
    await boot(deck.id);
    await until('opened at the start view', async () => {
      const c = await camera();
      return near(c.cx, 300, 1e-3) && near(c.cy, 250, 1e-3) && near(c.zoom, 1.5, 1e-6);
    }, { timeout: 6000 });
    await boot(deck.id, '&zoom=1');
    await sleep(800);
    const c = await camera();
    check(!(near(c.cx, 300, 1e-3) && near(c.zoom, 1.5, 1e-6)), `an address with ?zoom= still went to the start view: ${J(c)}`);
    await boot(deck.id);
    const chip = await ask(`return box(q('.velm-chrome-name'));`);
    check(chip, 'no board name chip');
    await click(page, chip.cx, chip.cy);
    const rows = await until('the Board menu', () => ask(`const m = q('.velm-chrome-menu'); return m && shown(m) ? qa('.velm-chrome-menu-label', m).map((n) => n.textContent) : false;`));
    for (const wanted of ['Commands…', 'Presentation mode', 'Go to start view', 'Set start view here', 'Settings…', 'Keyboard shortcuts', 'Documentation', 'About Velm']) {
      check(rows.includes(wanted), `the Board menu lacks ${wanted}: ${J(rows)}`);
    }
    await key(page, 'Escape');
  });

  // ── Settings ─────────────────────────────────────────────────────────────
  await step('settings: ⌘, opens Velm’s settings with the desktop’s three switches; Snap to grid is stored by velmd and survives a reload', async () => {
    await key(page, ',', COMMAND);
    await until('the settings', () => ask(`return shown(q('dialog.velm-settings-dialog'));`));
    const rows = await ask(`return qa('dialog.velm-settings-dialog [role="switch"]').map((n) => ({ name: n.closest('label') ? n.closest('label').querySelector('.velm-io-choice-name').textContent : null, on: n.checked }));`);
    check(J(rows.map((r) => r.name)) === J(['Align objects', 'Snap to grid', 'Fetch link previews']), `rows ${J(rows)}`);
    check(J(rows.map((r) => r.on)) === J([true, false, true]), `values ${J(rows)}`);
    await screenshot(page, 'settings');
    const snap = await ask(`return box(qa('dialog.velm-settings-dialog [role="switch"]')[1]);`);
    await click(page, snap.cx, snap.cy);
    await until('stored', async () => (await api('GET', '/api/v1/preferences')).snap_to_grid === true);
    await until('applied to the board', async () => (await ask(`const m = await mod(); return m.velm_snap_settings();`)).startsWith('1 1'), { timeout: 3000 });
    await key(page, 'Escape');
    await until('closed', () => ask(`return !q('dialog.velm-settings-dialog');`));
    // The page's own copy goes; velmd's stays.
    await ask(`localStorage.removeItem('velm.snapping'); return true;`);
    await boot(deck.id);
    await until('snap to grid from velmd', async () => (await ask(`const m = await mod(); return m.velm_snap_settings();`)).startsWith('1 1'), { timeout: 5000 });
    await viaPalette(page, 'snap to grid');
    await until('off again, and stored', async () => (await api('GET', '/api/v1/preferences')).snap_to_grid === false);
  });

  // ── Keyboard shortcuts, Documentation, About ────────────────────────────
  await step('shortcuts: the sheet is the desktop’s sections, generated from the command table', async () => {
    await viaPalette(page, 'keyboard shortcuts');
    const sheet = await until('the sheet', () => ask(`const d = q('dialog.velm-io-dialog[open]'); return d && q('.velm-sheet', d) ? {
      captions: qa('.velm-sheet caption', d).map((n) => n.textContent),
      rows: Object.fromEntries(qa('.velm-sheet tr', d).map((tr) => [tr.querySelector('th').textContent, tr.querySelector('td').textContent])) } : false;`));
    check(J(sheet.captions) === J(['Mouse and touch', 'Tools', 'Board', 'Edit', 'View', 'Preferences']), `captions ${J(sheet.captions)}`);
    const mod = COMMAND === MOD.meta ? '⌘' : 'Ctrl+';
    check(sheet.rows['Commands…'] === (COMMAND === MOD.meta ? '⌘K' : 'Ctrl+K'), `Commands… ${sheet.rows['Commands…']}`);
    check(sheet.rows['Presentation mode'] === (COMMAND === MOD.meta ? '⇧⌘P' : 'Ctrl+Shift+P'), `Presentation ${sheet.rows['Presentation mode']}`);
    check(sheet.rows.Select === 'V' && sheet.rows['Sticky note'] === 'N' && sheet.rows.Connector === 'C or L', `tools ${J(sheet.rows)}`);
    check(sheet.rows['Zoom in'] === '+' && sheet.rows.Delete === (COMMAND === MOD.meta ? '⌫' : 'Del or Backspace'), `zoom in ${J(sheet.rows['Zoom in'])}, delete ${J(sheet.rows.Delete)}`);
    check(mod && !('Zoom to 100%' in sheet.rows), 'a row for a key the browser keeps');
    // Laid out, not just listed: no section overlaps another, no cell runs out of its section,
    // and a section's rows are their own height (a stretched table spreads its rows apart).
    const layout = await ask(`const d = q('dialog.velm-io-dialog[open]');
      const tables = qa('.velm-sheet table', d).map((t) => ({ t, b: t.getBoundingClientRect() }));
      const problems = [];
      for (let i = 0; i < tables.length; i += 1) {
        for (let j = i + 1; j < tables.length; j += 1) {
          const [a, c] = [tables[i].b, tables[j].b];
          if (a.left < c.right - 1 && c.left < a.right - 1 && a.top < c.bottom - 1 && c.top < a.bottom - 1) problems.push('overlap ' + i + '/' + j);
        }
        const { t, b } = tables[i];
        const line = parseFloat(getComputedStyle(t.querySelector('th')).lineHeight) || 20;
        for (const cell of t.querySelectorAll('th, td')) {
          const r = cell.getBoundingClientRect();
          if (r.left < b.left - 1 || r.right > b.right + 1) problems.push('spills ' + cell.textContent);
          if (cell.scrollWidth > cell.clientWidth + 1) problems.push('clipped ' + cell.textContent);
        }
        if (!t.hasAttribute('data-prose')) {
          for (const tr of t.querySelectorAll('tr')) {
            if (tr.getBoundingClientRect().height > line * 2 + 8) problems.push('tall row ' + tr.textContent);
          }
        }
      }
      return { problems, prose: tables.filter(({ t }) => t.hasAttribute('data-prose')).length };`);
    check(layout.problems.length === 0 && layout.prose === 1, `sheet layout ${J(layout)}`);
    await screenshot(page, 'shortcuts');
    await key(page, 'Escape');
    await until('closed', () => ask(`return !q('dialog.velm-io-dialog[open]');`));
  });

  await step('about: Velm’s version and build, and which server holds the boards', async () => {
    await viaPalette(page, 'about');
    const text = await until('About', () => ask(`const d = q('dialog.velm-io-dialog[open]'); return d && q('.velm-about', d) ? q('.velm-about', d).textContent : false;`));
    const version = await ask(`const m = await mod(); return m.velm_version();`);
    check(text.startsWith(`Velm ${version}`), `About says ${J(text)}`);
    check(text.includes('No account, no cloud, no telemetry.'), 'not the desktop’s words');
    check(text.includes(new URL(velmd.base).host), `no server in ${J(text)}`);
    await key(page, 'Escape');
    await until('closed', () => ask(`return !q('dialog[open]');`));
  });

  await step('documentation: the desktop’s documents, each opened through window.open (the host’s open-link in a host)', async () => {
    await ask(`window.__vpOpened = []; window.open = (url) => { window.__vpOpened.push(String(url)); return null; }; return true;`);
    await viaPalette(page, 'documentation');
    const links = await until('the list', () => ask(`const d = q('dialog.velm-io-dialog[open]'); return d && q('.velm-docs', d) ? qa('.velm-docs a', d).map((a) => a.href) : false;`));
    check(links.length >= 3 && links.every((href) => href.startsWith('https://github.com/ibrahimbisen/Velm/blob/main/docs/')), `links ${J(links)}`);
    const first = await ask(`return box(q('dialog.velm-io-dialog[open] .velm-docs a'));`);
    await click(page, first.cx, first.cy);
    const opened = await until('opened', () => ask(`return window.__vpOpened.length ? window.__vpOpened : false;`));
    check(opened[0] === links[0], `opened ${J(opened)}`);
    await key(page, 'Escape');
    await until('closed', () => ask(`return !q('dialog[open]');`));
  });

  await step('translucent chrome: N/A in a browser, greyed with the reason, and running it does nothing', async () => {
    const why = await ask(`const c = await page('commands.js'); return c.availability(c.byId('ToggleTranslucency'), velmExtras.context());`);
    check(/browser/.test(why), `ToggleTranslucency: ${why}`);
  });

  // ── Board menu commands from the palette ─────────────────────────────────
  await step('board commands: Star and Unstar, Duplicate (opens the copy), Delete (Recently deleted, back to the library), New board', async () => {
    await viaPalette(page, 'star');
    await until('starred in velmd', async () => (await api('GET', '/api/v1/library')).starred?.includes(deck.id)
      || (await api('GET', '/api/v1/library')).boards.find((b) => b.id === deck.id)?.starred === true, { timeout: 5000 });
    await until('the toast', () => ask(`return said().some((s) => s.startsWith('Starred'));`));
    await viaPalette(page, 'star');
    await until('unstarred', async () => (await api('GET', '/api/v1/library')).boards.find((b) => b.id === deck.id)?.starred !== true, { timeout: 5000 });

    await viaPalette(page, 'duplicate board');
    const copyId = await until('on the copy', () => ask(`const id = new URLSearchParams(location.search).get('board'); return id && id !== ${J(deck.id)} ? id : false;`), { timeout: 15000 });
    // The copy opened at its own address, which has no `debug=1`: opened again with it.
    await boot(copyId);
    const deckOnCopy = await until('the copy has the frames', async () => {
      const text = await ask(`const m = await mod(); return m.velm_present_deck();`);
      return text.startsWith('[') && JSON.parse(text).length === 2;
    }, { timeout: 10000 });
    check(deckOnCopy, 'the copy lost the frames');

    await viaPalette(page, 'delete board');
    await until('the library page', () => ask(`return location.pathname.endsWith('boards.html');`), { timeout: 15000 });
    const library = await api('GET', '/api/v1/library');
    const trashed = (library.trashed || library.deleted || []).map((entry) => entry.id || entry);
    const row = library.boards.find((b) => b.id === copyId);
    check(trashed.includes(copyId) || (row && (row.trashed || row.deleted)), `the copy is not in Recently deleted: ${J({ trashed, row })}`);

    await boot(deck.id);
    await key(page, 'k', COMMAND);
    await until('the palette', () => ask(`return shown(q('dialog.velm-palette'));`));
    await type(page, 'new board');
    await key(page, 'Enter');
    await until('the name dialog', () => ask(`const d = q('dialog.velm-io-dialog[open]'); return d && q('input.velm-io-field', d) ? q('input.velm-io-field', d).value === 'Untitled board' : false;`));
    await ask(`const f = q('dialog.velm-io-dialog[open] input.velm-io-field'); f.value = 'Fresh'; f.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
    await key(page, 'Enter');
    await until('on Fresh', async () => {
      const id = await ask(`return new URLSearchParams(location.search).get('board');`);
      const boards = (await api('GET', '/api/v1/library')).boards;
      const fresh = boards.find((b) => b.title === 'Fresh');
      return fresh && id === fresh.id;
    }, { timeout: 15000 });
  });

  return page;
}

// ── hosted: the library framed by a host, as Open Bot Code frames it ────────

async function hostedRun(cdp) {
  const staticPort = await serveStatic();
  const appOrigin = `http://127.0.0.1:${staticPort}`;
  const data = path.join(temp, 'hosted');
  fs.mkdirSync(data);
  const velmd = await startSidecar(data, appOrigin);
  const api = apiClient(velmd);
  const alpha = await api('POST', '/api/v1/boards', 'Alpha', 'text/plain');
  const beta = await api('POST', '/api/v1/boards', 'Beta', 'text/plain');
  const site = await serveLinkPage();
  const page = await openPage(cdp);
  const top = (body) => js(page, body);
  const inTab = async (id, body) => js(page, body, await frameContext(page, id));
  const hostUrl = (settings) =>
    `${appOrigin}/host.html#${encodeURIComponent(J({ apiBase: velmd.base, token: velmd.token, settings }))}`;
  const log = (type) => top(`return hostLog.filter((m) => m.type === ${J(type)});`);
  const openTab = async (board) => {
    await top(`velmWindow().velmShell.openTab(${J({ id: board.id, title: board.title })}); return true;`);
    await until(`${board.title} ready`, () =>
      top(`const t = velmWindow().velmShell.tabs.find((t) => t.id === ${J(board.id)}); return Boolean(t) && t.state === 'ready' && Boolean(tabFrame(${J(board.id)}));`),
      { timeout: 60000 });
    await until(`${board.title}'s extras`, () => inTab(board.id, `return Boolean(window.velmExtras);`), { timeout: 10000 });
    await inTab(board.id, WATCH_STATUS);
  };

  await step('hosted: a host that shows Velm’s settings itself is sent velm:settings — schema, values, revision', async () => {
    await navigate(page, hostUrl('host'));
    await until('velm:ready', () => top(`return hostLog.some((m) => m.type === 'velm:ready' && m.page === 'library');`), { timeout: 30000 });
    const message = await until('velm:settings', async () => (await log('velm:settings')).at(-1), { timeout: 10000 });
    check(J(message.schema.map((row) => row.key)) === J(['align_objects', 'snap_to_grid', 'link_previews']), `schema ${J(message.schema)}`);
    check(message.schema.every((row) => row.type === 'boolean' && row.label && row.description), `schema rows ${J(message.schema)}`);
    check(message.values.link_previews === true && message.values.align_objects === true, `values ${J(message.values)}`);
    check(typeof message.revision === 'string' && message.revision.length > 0, `revision ${J(message.revision)}`);
  });

  await step('hosted: velm:set-setting turns Fetch link previews off in velmd, and the host hears the new values', async () => {
    const before = (await log('velm:settings')).length;
    await top(`hostSend('velm:set-setting', { key: 'link_previews', value: false }); return true;`);
    await until('velmd off', async () => (await api('GET', '/api/v1/preferences')).link_previews === false);
    const message = await until('velm:settings again', async () => {
      const all = await log('velm:settings');
      return all.length > before ? all.at(-1) : false;
    });
    check(message.values.link_previews === false, `values ${J(message.values)}`);
    await top(`hostSend('velm:set-setting', { key: 'theme', value: 'dark' }); return true;`);
    const refused = await until('a refusal', async () => (await log('velm:settings')).find((m) => m.error) || false);
    check(/not a setting/.test(refused.error), `refusal ${J(refused)}`);
  });

  let farCard = null;
  await step('hosted: with previews off, a pasted link is not fetched — not by the loop, not by velmd — and the command says so', async () => {
    await openTab(alpha);
    check((await inTab(alpha.id, `return velmReports.links().mounted;`)) === false, 'the loop runs with previews off');
    const address = `${site.base}page-off.html`;
    const home = await inTab(alpha.id, CAMERA);
    check((await inTab(alpha.id, `const m = await mod(); return m.velm_paste_text(${J(address)});`)) === 1, 'no card made');
    // A second card, far off screen: only *Fill in link cards* asks for one nobody can see.
    await inTab(alpha.id, `const m = await mod(); m.velm_clear_selection(); return m.velm_camera_set(${home.cx} + 50000, ${home.cy} + 50000, ${home.zoom});`);
    check((await inTab(alpha.id, `const m = await mod(); return m.velm_paste_text(${J(`${site.base}page-far.html`)});`)) === 1, 'no far card made');
    farCard = await inTab(alpha.id, `const m = await mod(); const b = JSON.parse(m.selection_summary()).bounds; m.velm_clear_selection(); return b;`);
    check(farCard && Math.abs(farCard.x - home.cx) > 20000, `the far card landed at ${J(farCard)}`);
    await inTab(alpha.id, `const m = await mod(); return m.velm_camera_set(${home.cx}, ${home.cy}, ${home.zoom});`);
    await sleep(2500);
    check(!site.hits.some((hit) => hit.startsWith('/page')), `fetched: ${J(site.hits)}`);
    // velmd itself answers the offline card and asks nobody, even when a tab asks it straight.
    const answer = await api('GET', `/api/v1/link-preview?url=${encodeURIComponent(address)}`);
    await sleep(300);
    check(!site.hits.some((hit) => hit.startsWith('/page')), `velmd fetched with previews off: ${J(answer)}`);
    await top(`hostSend('velm:run-command', { id: 'FetchLinkPreviews' }); return true;`);
    await until('the sentence', () => inTab(alpha.id, `return said().some((s) => /Link previews are off/.test(s));`), { timeout: 5000 });
  });

  await step('hosted: previews on again — the loop fills the card on screen; Fill in link cards asks for every card, the far one too, once', async () => {
    const count = (path) => site.hits.filter((hit) => hit === path).length;
    await top(`hostSend('velm:set-setting', { key: 'link_previews', value: true }); return true;`);
    await until('the loop back', () => inTab(alpha.id, `return velmReports.links().mounted === true;`), { timeout: 5000 });
    await until('the card on screen fetched and filled', async () =>
      count('/page-off.html') > 0 && (await inTab(alpha.id, `return velmReports.links().wanting;`)) === 0, { timeout: 20000 });
    check(count('/page-far.html') === 0, 'the loop asked for a card off screen');
    const targets = await inTab(alpha.id, `const m = await mod(); return JSON.parse(m.velm_link_targets());`);
    check(targets.length === 2 && targets.every((t) => t.doc && t.url.startsWith(site.base)), `targets ${J(targets)}`);
    await top(`hostSend('velm:run-command', { id: 'FetchLinkPreviews' }); return true;`);
    await until('"Fetching 2 links"', () => inTab(alpha.id, `return said().includes('Fetching 2 links');`), { timeout: 5000 })
      .catch(async (error) => {
        throw new Error(`${error.message}; said ${J(await inTab(alpha.id, 'return said();'))}`);
      });
    await until('the far card fetched', () => count('/page-far.html') === 1, { timeout: 20000 });
    // Asked once a session: a second run asks nobody.
    await sleep(500);
    await top(`hostSend('velm:run-command', { id: 'FetchLinkPreviews' }); return true;`);
    await until('the desktop\'s sentence', () => inTab(alpha.id, `return said().includes('Every card here has already been asked for');`), { timeout: 5000 });
    // The far card was filled by the command: on screen, it lacks nothing, and the loop has no reason to ask.
    const far = farCard;
    await inTab(alpha.id, `const m = await mod(); const [zoom] = m.velm_camera_now().split(' ').map(Number); return m.velm_camera_set(${far.x + far.w / 2}, ${far.y + far.h / 2}, zoom);`);
    await until('the far card filled', async () => {
      const wants = await inTab(alpha.id, `const m = await mod(); return JSON.parse(m.velm_link_wants()).length;`);
      return wants === 0;
    }, { timeout: 10000 });
    await sleep(1000);
    check(count('/page-far.html') === 1, `the far page was asked for ${count('/page-far.html')} times`);
  });

  await step('hosted: Settings… goes to the host when it shows them (velm:open-settings), and opens Velm’s own when it does not', async () => {
    const asked = (await log('velm:open-settings')).length;
    await top(`hostSend('velm:run-command', { id: 'OpenSettings' }); return true;`);
    const message = await until('velm:open-settings', async () => {
      const all = await log('velm:open-settings');
      return all.length > asked ? all.at(-1) : false;
    });
    check(message.section === 'velm', `message ${J(message)}`);
    await sleep(300);
    check(!(await inTab(alpha.id, `return Boolean(q('dialog.velm-settings-dialog'));`)), 'the tab opened its own as well');
    // A host that does not: the same request opens the dialog in the tab.
    await top(`hostInit.settings = 'page'; hostSend('velm:init', hostInit); return true;`);
    await sleep(300);
    await top(`hostSend('velm:run-command', { id: 'OpenSettings' }); return true;`);
    await until('the dialog in the tab', () => inTab(alpha.id, `return shown(q('dialog.velm-settings-dialog'));`));
    await inTab(alpha.id, `q('dialog.velm-settings-dialog').querySelector('button').click(); return true;`);
    await top(`hostInit.settings = 'host'; hostSend('velm:init', hostInit); return true;`);
  });

  await step('hosted: real keys reach the tab — ⌘K in the board frame opens its palette', async () => {
    const spot = await top(`const f = tabFrame(${J(alpha.id)}); const r = f.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };`);
    await click(page, spot.x, spot.y);
    await key(page, 'k', COMMAND);
    await until('the palette in the tab', () => inTab(alpha.id, `return shown(q('dialog.velm-palette'));`));
    await key(page, 'Escape');
    await until('closed', () => inTab(alpha.id, `return !q('dialog.velm-palette');`));
  });

  await step('hosted: presenting tells the host (velm:presentation), hides the tab strip, and velm:end-presentation ends it', async () => {
    const strip = await top(`const r = velmDoc().querySelector('.velm-tabs').getBoundingClientRect(); return r.height;`);
    const spot = await top(`const f = tabFrame(${J(alpha.id)}); const r = f.getBoundingClientRect(); return { x: r.x, y: r.y };`);
    await inTab(alpha.id, `const m = await mod(); m.fit_board(); return m.set_tool('frame');`);
    await drag(page, [spot.x + 200, spot.y + 200], [spot.x + 600, spot.y + 450]);
    await sleep(200);
    await inTab(alpha.id, `const m = await mod(); if (m.velm_caret_open()) m.velm_caret_commit(); m.velm_clear_selection(); return true;`);
    await until('a frame', async () => {
      const text = await inTab(alpha.id, `const m = await mod(); return m.velm_present_deck();`);
      return text.startsWith('[') && JSON.parse(text).length === 1;
    });
    const told = (await log('velm:presentation')).length;
    await top(`hostSend('velm:run-command', { id: 'PresentationMode' }); return true;`);
    const on = await until('velm:presentation on', async () => (await log('velm:presentation')).slice(told).find((m) => m.active === true) || false);
    check(on.board === alpha.id, `message ${J(on)}`);
    await until('the strip hidden', () => top(`return velmDoc().documentElement.hasAttribute('data-velm-presenting-tab') && getComputedStyle(velmDoc().querySelector('.velm-tabs')).display === 'none';`));
    check(strip > 0, 'no strip to hide');
    check(await inTab(alpha.id, `return document.documentElement.hasAttribute('data-velm-presenting');`), 'the tab is not presenting');
    await screenshot(page, 'hosted-presenting');
    await top(`hostSend('velm:end-presentation'); return true;`);
    await until('velm:presentation off', async () => (await log('velm:presentation')).slice(told).some((m) => m.active === false));
    await until('the strip back', () => top(`return !velmDoc().documentElement.hasAttribute('data-velm-presenting-tab') && getComputedStyle(velmDoc().querySelector('.velm-tabs')).display !== 'none';`));
    check(!(await inTab(alpha.id, `return document.documentElement.hasAttribute('data-velm-presenting');`)), 'still presenting');
  });

  await step('hosted: a switch changed in one tab reaches the other tab and the host', async () => {
    await openTab(beta);
    const before = (await log('velm:settings')).length;
    await top(`velmWindow().velmShell.activate(${J(alpha.id)}); return true;`);
    await top(`hostSend('velm:run-command', { id: 'ToggleMinimap' }); return true;`);
    await until('Alpha’s minimap', () => inTab(alpha.id, `return velmExtras.minimap().shown === true;`));
    await until('Beta told', () => inTab(beta.id, `return velmExtras.settings().minimap === true;`), { timeout: 5000 });
    await until('Beta’s minimap on', () => inTab(beta.id, `return velmExtras.minimap().shown === true;`), { timeout: 5000 });
    const message = await until('the host told', async () => {
      const all = await log('velm:settings');
      return all.length > before && all.at(-1).values.minimap === true ? all.at(-1) : false;
    });
    check(message.values.minimap === true, `host values ${J(message.values)}`);
    check((await api('GET', '/api/v1/preferences')).minimap === true, 'velmd does not have it');
    await top(`hostSend('velm:run-command', { id: 'ToggleMinimap' }); return true;`);
    await until('off everywhere', async () => (await inTab(beta.id, `return velmExtras.settings().minimap;`)) === false, { timeout: 5000 });
  });

  await step('hosted: Documentation in a tab hands each link to the host (velm:open-link)', async () => {
    await top(`hostSend('velm:run-command', { id: 'Documentation' }); return true;`);
    await until('the list', () => inTab(alpha.id, `return Boolean(q('dialog.velm-io-dialog[open] .velm-docs a'));`));
    const links = (await log('velm:open-link')).length;
    await inTab(alpha.id, `q('dialog.velm-io-dialog[open] .velm-docs a').click(); return true;`);
    const message = await until('velm:open-link', async () => (await log('velm:open-link')).slice(links)[0] || false);
    check(message.url.startsWith('https://github.com/ibrahimbisen/Velm/blob/main/docs/'), `url ${message.url}`);
    await inTab(alpha.id, `q('dialog.velm-io-dialog[open] button').click(); return true;`);
  });

  await step('hosted: Close board closes the tab; the library’s own ⌘K lists every command, board ones greyed', async () => {
    await top(`hostSend('velm:run-command', { id: 'CloseBoard' }); return true;`);
    await until('Alpha’s tab gone', () => top(`return !velmWindow().velmShell.tabs.some((t) => t.id === ${J(alpha.id)});`), { timeout: 10000 });
    await top(`velmWindow().velmShell.activate(null); return true;`);
    await until('the library in front', () => top(`return velmWindow().velmShell.active === null;`));
    await click(page, 640, 600);
    await key(page, 'k', COMMAND);
    await until('the library palette', () => top(`const d = velmDoc().querySelector('dialog.velm-palette'); return Boolean(d && d.open);`));
    const rows = await top(`return [...velmDoc().querySelectorAll('.velm-palette-row')].map((n) => ({ id: n.dataset.command, why: n.querySelector('.velm-palette-why') ? n.querySelector('.velm-palette-why').textContent : null }));`);
    check(rows.length === 60, `${rows.length} rows`);
    const why = Object.fromEntries(rows.map((r) => [r.id, r.why]));
    check(why.ZoomIn === 'Open a board first', `ZoomIn ${why.ZoomIn}`);
    check(why.About === null && why.KeyboardShortcuts === null && why.NewBoard === null, `library rows ${J(why)}`);
    await key(page, 'Escape');
    await top(`hostSend('velm:run-command', { id: 'About' }); return true;`);
    const about = await until('About on the library', () => top(`const n = velmDoc().querySelector('dialog[open] .velm-about'); return n ? n.textContent : false;`));
    check(/^Velm \d+\.\d+\.\d+/.test(about), `About ${about}`);
  });

  await step('hosted: nothing secret in any message the host was sent', async () => {
    const all = await top(`return JSON.stringify(hostLog);`);
    check(!all.includes(velmd.token), 'the token reached the host in a message');
  });
}

// ── the run ──────────────────────────────────────────────────────────────────

async function main() {
  const chrome = await launchChrome();
  try {
    if (args.only !== 'hosted') {
      try {
        await standaloneRun(chrome.cdp);
      } catch (error) {
        failed += 1;
        console.log(`FAIL standalone setup\n     ${error && error.stack ? error.stack : error}`);
      }
    }
    if (args.only !== 'standalone') {
      try {
        await hostedRun(chrome.cdp);
      } catch (error) {
        failed += 1;
        console.log(`FAIL hosted setup\n     ${error && error.stack ? error.stack : error}`);
      }
    }
  } finally {
    for (const page of pages) {
      for (const line of page.exceptions) console.log(`# exception: ${line}`);
      for (const line of page.console) console.log(`# console: ${line}`);
      if (page.exceptions.length) failed += 1;
    }
    // `Browser.close` first: Chrome then stops its helpers and lets go of the profile before it
    // exits, where a signal can leave a helper still writing into it while it is removed.
    const gone = new Promise((resolve) => {
      if (chrome.child.exitCode !== null) resolve();
      else chrome.child.once('exit', resolve);
    });
    await Promise.race([chrome.cdp.send('Browser.close').catch(() => {}), sleep(2000)]);
    chrome.cdp.close();
    if (!(await Promise.race([gone.then(() => true), sleep(5000).then(() => false)]))) {
      chrome.child.kill();
      await Promise.race([gone, sleep(5000)]);
    }
  }
}

try {
  await main();
} catch (error) {
  failed += 1;
  console.log(`FAIL setting up\n     ${error && error.stack ? error.stack : error}`);
} finally {
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
  for (const child of children) child.kill('SIGKILL');
  if (args.keep) {
    console.log(`# kept: ${temp}`);
    for (const shot of shots) console.log(`# screenshot: ${shot}`);
  } else {
    await removeTemp(temp);
  }
}

/** Removes the throwaway folder; a straggling Chrome helper gets a few seconds, then a note. */
async function removeTemp(dir) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      return;
    } catch (error) {
      if (attempt >= 5) {
        console.log(`# left ${dir} behind: ${error.code || error}`);
        return;
      }
      await sleep(1000);
    }
  }
}
console.log(failed ? `# ${passed} passed, ${failed} failed` : `# all ${passed} passed`);
process.exitCode = failed ? 1 : 0;
