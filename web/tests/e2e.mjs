#!/usr/bin/env node
// The web client in a real browser, against a real velmd: the library's filing, the board tabs,
// the theme, and the host protocol (`docs/embed/protocol.md`) — the parts `node --test` can
// only check in pieces.
//
//   node web/tests/e2e.mjs --velmd <path to velmd> [--chrome <path>] [--dist web/dist]
//                          [--headed] [--keep] [--only hosted|standalone|export]
//
// Needs a built bundle (`scripts/build-web.sh`) and a built velmd (`cargo build -p velmd`).
// Only Node's own modules: Chrome is driven over the DevTools protocol with Node's WebSocket.
//
// ⚠ It never touches a real Velm folder. Every folder it uses — three velmd data folders and a
// Chrome profile — is made under the system's temporary directory and removed at the end
// (`--keep` keeps them, with the screenshots and the exported pictures, and prints where).
//
// What it runs:
// - **hosted** — a host page on one origin frames `boards.html?embed=1`, and velmd runs as a
//   sidecar on another origin with a token, as Open Bot Code runs it. The host answers the
//   handshake, then the test files boards through the real menus and dialogs, opens boards in
//   tabs, switches the theme live, asks for a flush, restarts velmd on a new port and token,
//   and checks the token never reaches a URL or storage.
// - **standalone** — velmd serves the bundle itself on loopback with no token, and the library
//   opens a board in a tab with no host above it.
// - **export** — a sidecar velmd serves the bundle and the machine's faces (QA-12). A board with
//   Arabic, Japanese, Thai and emoji in a table, a chart's categories, a mind map, a kanban board
//   and two stickies on a frame is exported by tabs that never had them on screen: the FIRST
//   PNG draws every word with its face (no NO GLYPH in any tile, and the same pixels as a second
//   export), the first SVG and PDF are byte for byte the ones a tab that showed the words
//   writes, and with the font route failing the export says which characters are boxes and why.

import { execFileSync, spawn } from 'node:child_process';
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
  const out = { velmd: null, chrome: null, dist: path.join(REPO, 'web', 'dist'), headed: false, keep: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--velmd') out.velmd = argv[++i];
    else if (arg === '--chrome') out.chrome = argv[++i];
    else if (arg === '--dist') out.dist = path.resolve(argv[++i]);
    else if (arg === '--headed') out.headed = true;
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
  ['the bundle', path.join(args.dist, 'boards.html')],
]) {
  if (!fs.existsSync(file)) {
    console.error(`e2e: ${what} is not at ${file}.`);
    process.exit(2);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'velm-e2e-'));
// The bundle is served from a copy taken now: in a tree several people build into, a rebuild
// in the middle of a run would otherwise hand later steps a different bundle — or a file caught
// half-written — and fail them for something this run never tested.
const bundle = path.join(temp, 'dist');
fs.cpSync(args.dist, bundle, { recursive: true });
const children = new Set();
const servers = new Set();
const shots = [];
/** Every page opened, for the diagnostics at the end — a run that fails still reports. */
const pages = [];
let failures = 0;

// ── small helpers ────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, probe, { timeout = 15000, every = 100 } = {}) {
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

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function step(name, run) {
  const began = Date.now();
  try {
    await run();
    console.log(`ok   ${name} (${Date.now() - began} ms)`);
  } catch (error) {
    failures += 1;
    // The whole message, which may run over several lines (a step that collects its problems),
    // then where it was thrown.
    const lines = error instanceof Error
      ? [`Error: ${error.message}`.split('\n'), (error.stack || '').split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 2)].flat()
      : [String(error)];
    console.log(`FAIL ${name}\n     ${lines.join('\n     ')}`);
    throw error;
  }
}

/** Ends a child and waits until it has: SIGTERM, then SIGKILL after `ms`. */
async function endChild(child, ms = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), ms);
  await gone;
  clearTimeout(timer);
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

// ── the static server: the host page, and the bundle under /velm/ ────────────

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
 * The host's half of the protocol, as small as it can be: frame the library, answer every
 * hello with the init, keep every message, and let the test send any message.
 */
const HOST_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>e2e host</title>
<link rel="icon" href="data:,">
<style>html,body{margin:0;height:100%;background:#1a1a1a}iframe{border:0;display:block;width:100%;height:100%}</style>
<iframe id="velm" allow="webgpu; clipboard-read; clipboard-write; fullscreen"></iframe>
<script>
  const config = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  const frame = document.getElementById('velm');
  window.hostLog = [];
  window.savedFiles = [];
  // What the host answers the next save with; a step changes it to cancel or fail one.
  window.saveAnswers = [];
  window.hostInit = { apiBase: config.apiBase, token: config.token, theme: config.theme, files: config.files };
  window.hostSend = (type, fields = {}) =>
    frame.contentWindow.postMessage({ ...fields, type, protocol: 1 }, location.origin);
  addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.protocol !== 1) return;
    hostLog.push(data);
    if (data.type === 'velm:hello') hostSend('velm:init', hostInit);
    if (data.type === 'velm:save-file') {
      savedFiles.push({ name: data.name, mime: data.mime, text: new TextDecoder().decode(data.bytes) });
      hostSend('velm:file-saved', { id: data.id, ...(saveAnswers.shift() || { saved: true }) });
    }
  });
  frame.src = '/velm/boards.html?embed=1&debug=1';
</script>`;

/** A screenshot's pixels: 8-bit RGB or RGBA, not interlaced — what Chrome's PNGs are. */
function decodePng(buffer) {
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    const kind = buffer.toString('latin1', at + 4, at + 8);
    const data = buffer.subarray(at + 8, at + 8 + length);
    if (kind === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const [depth, type, , , interlace] = data.subarray(8, 13);
      if (depth !== 8 || (type !== 2 && type !== 6) || interlace !== 0) throw new Error(`a PNG this reader cannot: ${depth}/${type}/${interlace}`);
      channels = type === 6 ? 4 : 3;
    } else if (kind === 'IDAT') {
      idat.push(data);
    } else if (kind === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[y * stride + x - channels] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels] : 0;
      let v = raw[line + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const guess = a + b - c;
        const [da, db, dc] = [Math.abs(guess - a), Math.abs(guess - b), Math.abs(guess - c)];
        v += da <= db && da <= dc ? a : db <= dc ? b : c;
      }
      out[y * stride + x] = v & 255;
    }
  }
  const pixel = (x, y) => {
    const i = (y * width + x) * channels;
    return [out[i], out[i + 1], out[i + 2]];
  };
  return { width, height, pixel };
}

/** WCAG 2 contrast between two sRGB colours, 1 to 21. */
function contrast(one, two) {
  const luminance = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [luminance(one), luminance(two)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

/** A solid-colour RGBA PNG, `size` pixels square: a real picture for velmd to fetch and store. */
function solidPng(size, [r, g, b]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA, deflate, no filter, no interlace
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
 * A web page for a link card to name, on 127.0.0.1: its title, blurb, picture and icon, as
 * OpenGraph and `<link rel=icon>` give them. velmd's link-preview route fetches it, exactly as
 * it would fetch a site on the internet, and `hits` keeps every path it asked for.
 */
async function serveLinkPage() {
  const hits = [];
  const picture = solidPng(64, [0, 124, 247]);
  const icon = solidPng(16, [242, 92, 84]);
  let base = '';
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://host.invalid');
    hits.push(pathname);
    if (pathname === '/page.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><html><head><meta charset="utf-8">
<title>Velm link check</title>
<meta property="og:title" content="Velm link check">
<meta property="og:description" content="A page the e2e test serves for velmd to read.">
<meta property="og:image" content="${base}picture.png">
<link rel="icon" sizes="16x16" href="${base}icon.png">
</head><body>Velm link check</body></html>`);
    } else if (pathname === '/picture.png' || pathname === '/icon.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(pathname === '/icon.png' ? icon : picture);
    } else {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not here\n');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/`;
  const close = () => {
    // velmd's client may hold a kept-alive connection; ended here rather than waited for.
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return { base, hits, close };
}

/**
 * Bundle paths the static server answers late, in milliseconds: a slow machine on a cold load,
 * made to order for the step that needs one (QA-6's paste while a board opens).
 */
const slow = new Map();

function serveStatic(dist) {
  const root = path.resolve(dist);
  const server = http.createServer((request, response) => {
    const late = slow.get(new URL(request.url, 'http://host.invalid').pathname);
    if (late) setTimeout(() => serve(request, response), late);
    else serve(request, response);
  });
  const serve = (request, response) => {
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
  };
  servers.add(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

// ── velmd ────────────────────────────────────────────────────────────────────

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

function cleanEnv() {
  const env = { ...process.env };
  delete env.VELMD_TOKEN;
  return env;
}

/** velmd as Open Bot Code runs it: a sidecar on a random port, with a token. */
async function startSidecar({ dataDir, appOrigin = null, web = null }) {
  const token = randomBytes(32).toString('hex');
  const argv = ['serve', '--sidecar', '--data-dir', dataDir, '--port', '0'];
  // A sidecar serving the bundle itself is its own page's origin and needs no other.
  if (appOrigin) argv.push('--app-origin', appOrigin);
  if (web) argv.push('--web', web);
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

/** velmd serving the bundle itself on loopback, with no token: the standalone page. */
async function startStandalone({ dataDir, web }) {
  const port = await freePort();
  const child = spawnVelmd(['serve', '--data-dir', dataDir, '--port', String(port), '--web', web], cleanEnv());
  child.stdout.resume();
  const base = `http://127.0.0.1:${port}/`;
  await until('the standalone velmd', async () => (await fetch(`${base}api/v1/health`)).ok, { timeout: 30000 });
  return { child, token: null, base };
}

/** Stops a velmd the way its parent going away does: stdin closes; killed after 10 s. */
async function stopVelmd(child) {
  if (child.exitCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  try {
    child.stdin.end();
  } catch {
    /* already closed */
  }
  if (process.platform !== 'win32') child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  await gone;
  clearTimeout(timer);
}

function apiClient(server) {
  return async function api(method, route, body, contentType = 'application/json') {
    const headers = {};
    if (server.token) headers.authorization = `Bearer ${server.token}`;
    if (body !== undefined) headers['content-type'] = contentType;
    const response = await fetch(new URL(route, server.base), {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
}

// ── Chrome over the DevTools protocol ────────────────────────────────────────

/** The longest any one DevTools command may take; see `Cdp.send`. */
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

  /**
   * One command. ⚠ **Never waits forever**: this run holds `velm-lock.sh`, so a command that
   * is never answered — an evaluate waiting on a frame in a page that went to the background
   * stops every other job on the machine. No command here takes a minute.
   */
  send(method, params = {}, sessionId = undefined) {
    this.serial += 1;
    const id = this.serial;
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.waiting.delete(id)) return;
        reject(new Error(`${method}: no answer in ${CDP_TIMEOUT_MS / 1000} s (a page sent to the background stops its frames)`));
      }, CDP_TIMEOUT_MS);
      timer.unref();
      const settle = (done) => (value) => {
        clearTimeout(timer);
        done(value);
      };
      this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject), method });
    });
  }

  close() {
    this.socket.close();
  }
}

/** The Chrome this run drives, for `gpuFootprint`. */
let chromeChild = null;
/** `gpuFootprint` with the library up and no board open yet: what the boards' figures add to. */
let libraryFootprint = null;

/**
 * Chrome's GPU process as footprint(1) counts it, in MiB: its whole footprint, its GPU
 * allocations (the categories marked `(graphics)`) and its IOSurfaces (a canvas's buffers among
 * them). For a figure in the report, never a check: it counts every page Chrome draws, and
 * frees land when the GPU gets to them. `null` off macOS or if it cannot be read.
 */
function gpuFootprint() {
  if (process.platform !== 'darwin' || !chromeChild) return null;
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter(Boolean)
      .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
    const ours = new Set([chromeChild.pid]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const row of rows) {
        if (!ours.has(row.pid) && ours.has(row.ppid)) {
          ours.add(row.pid);
          grew = true;
        }
      }
    }
    const gpu = rows.find((row) => ours.has(row.pid) && row.command.includes('--type=gpu-process'));
    if (!gpu) return null;
    const text = execFileSync('footprint', ['-f', 'bytes', String(gpu.pid)], { encoding: 'utf8' });
    let graphics = 0;
    let surfaces = 0;
    for (const line of text.split('\n')) {
      const row = /^\s*(\d+) B\s+\d+ B\s+\d+ B\s+\d+\s+(.+?)\s*$/.exec(line);
      if (!row) continue;
      if (row[2].includes('(graphics)')) graphics += Number(row[1]);
      if (row[2] === 'IOSurface') surfaces += Number(row[1]);
    }
    const mib = (bytes) => Math.round(bytes / 1048576);
    return { total: mib(Number((/Footprint: (\d+) B/.exec(text) || [])[1] || 0)), graphics: mib(graphics), surfaces: mib(surfaces) };
  } catch {
    return null;
  }
}

async function launchChrome() {
  const profile = path.join(temp, 'chrome');
  fs.mkdirSync(profile);
  const flags = [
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
  if (!args.headed) flags.unshift('--headless=new');
  const child = spawn(args.chrome, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  chromeChild = child;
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

/** One page, with everything the page says kept for the report. */
async function openPage(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = { cdp, sessionId, exceptions: [], console: [], security: [], network: [] };
  pages.push(page);
  const requests = new Map();
  cdp.listeners.add((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      page.exceptions.push(`${details.exception?.description || details.text} (${details.url || ''}:${details.lineNumber})`);
    } else if (message.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(message.params.type)) {
      page.console.push(message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
    } else if (message.method === 'Log.entryAdded') {
      const { entry } = message.params;
      if (/Content Security Policy|Refused to/.test(entry.text)) page.security.push(entry.text);
      else if (entry.level === 'error' && entry.source !== 'network') page.console.push(entry.text);
    } else if (message.method === 'Network.requestWillBeSent') {
      requests.set(message.params.requestId, message.params.request.url);
    } else if (message.method === 'Network.responseReceived') {
      const { response } = message.params;
      if (response.status >= 400) page.network.push(`${response.status} ${response.url}`);
    } else if (message.method === 'Network.loadingFailed' && !message.params.canceled) {
      page.network.push(`${message.params.errorText} ${requests.get(message.params.requestId) || ''}`);
    }
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  return page;
}

/**
 * Goes to `url` (or reloads, with no `url`) and waits for the new document — never answering
 * from the old one. A reload is its own command: navigating to the address the page is already
 * on, fragment and all, is a same-document navigation that loads nothing.
 */
async function navigate(page, url = null) {
  await page.cdp.send('Runtime.evaluate', { expression: 'window.__e2eStale = true' }, page.sessionId);
  if (url) await page.cdp.send('Page.navigate', { url }, page.sessionId);
  else await page.cdp.send('Page.reload', { ignoreCache: true }, page.sessionId);
  await until('the new page', async () => {
    const answer = await page.cdp.send(
      'Runtime.evaluate',
      { expression: "!window.__e2eStale && document.readyState === 'complete'", returnByValue: true },
      page.sessionId,
    );
    return answer.result && answer.result.value === true;
  });
}

/**
 * Runs `body` (statements, `return` a JSON value) in the top page with these helpers:
 * `velmWindow()` (the framed Velm page in a host, the page itself standalone), `velmDoc()`,
 * `tabWindow(n)` (the n-th board frame), `frontWindow()` (the board in front), `paste(text)`
 * (a paste on the board in front), `cellOf(title)`, `byText(root, selector, text)`.
 */
async function run(page, body) {
  const expression = `(async () => {
    const velmWindow = () => { const frame = document.getElementById('velm'); return frame ? frame.contentWindow : window; };
    const velmDoc = () => velmWindow().document;
    const tabWindow = (n = 0) => { const frame = velmDoc().querySelectorAll('iframe.velm-tab-frame')[n]; return frame ? frame.contentWindow : null; };
    const frontWindow = () => { const frame = velmDoc().querySelector('iframe.velm-tab-frame:not([data-hidden])'); return frame ? frame.contentWindow : null; };
    const paste = (text) => {
      const w = frontWindow();
      const data = new w.DataTransfer();
      data.setData('text/plain', text);
      const event = new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      w.document.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const byText = (root, selector, text) => [...root.querySelectorAll(selector)].find((node) => node.textContent.trim().includes(text)) || null;
    const cellOf = (title) => [...velmDoc().querySelectorAll('.velm-lib-cell')].find((cell) => {
      const card = cell.querySelector('.velm-lib-card');
      return card && card.textContent.includes(title);
    }) || null;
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

async function screenshot(page, name) {
  const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
  const file = path.join(temp, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  shots.push(file);
}

// ── page actions, through the real controls ──────────────────────────────────

/** Chooses `label` in the menu that is open. */
const PICK_MENU = (label) => `
  const menu = velmDoc().querySelector('.velm-menu');
  if (!menu) return 'no menu';
  const item = [...menu.querySelectorAll('.velm-menu-item')].find((node) => node.textContent.trim() === ${JSON.stringify(label)});
  if (!item) return 'no item ' + ${JSON.stringify(label)} + ' in ' + [...menu.querySelectorAll('.velm-menu-item')].map((n) => n.textContent.trim()).join(' | ');
  item.click();
  return 'ok';`;

/** Fills the open dialog's first field (when `value` is given), picks a choice, and submits. */
const SUBMIT_DIALOG = ({ value = null, choice = null } = {}) => `
  const dialog = velmDoc().querySelector('dialog.velm-dialog[open]');
  if (!dialog) return 'no dialog';
  if (${JSON.stringify(choice)} !== null) {
    const row = [...dialog.querySelectorAll('.velm-dialog-choice')].find((node) => node.textContent.trim() === ${JSON.stringify(choice)});
    if (!row) return 'no choice';
    row.querySelector('input').click();
  }
  if (${JSON.stringify(value)} !== null) {
    const field = dialog.querySelector('.velm-dialog-field');
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  dialog.querySelector('button[type=submit]').click();
  return 'ok';`;

async function menuOn(page, title, label) {
  check((await run(page, `const cell = cellOf(${JSON.stringify(title)}); if (!cell) return false; cell.querySelector('.velm-lib-more').click(); return true;`)), `no card for ${title}`);
  await until(`the menu for ${title}`, () => run(page, `return Boolean(velmDoc().querySelector('.velm-menu'));`));
  const picked = await run(page, PICK_MENU(label));
  check(picked === 'ok', picked);
}

async function submitDialog(page, options) {
  await until('a dialog', () => run(page, `return Boolean(velmDoc().querySelector('dialog.velm-dialog[open]'));`));
  const done = await run(page, SUBMIT_DIALOG(options));
  check(done === 'ok', done);
  await until('the dialog to close', () => run(page, `return !velmDoc().querySelector('dialog.velm-dialog[open]');`));
}

async function scope(page, label) {
  const clicked = await run(page, `const row = byText(velmDoc(), '.velm-lib-scope', ${JSON.stringify(label)}); if (!row) return false; row.click(); return true;`);
  check(clicked, `no scope row ${label}`);
}

// ── the runs ─────────────────────────────────────────────────────────────────

async function hostedRun(cdp) {
  const { port: staticPort } = await serveStatic(bundle);
  const appOrigin = `http://127.0.0.1:${staticPort}`;
  const dataDir = path.join(temp, 'hosted');
  fs.mkdirSync(dataDir);
  let velmd = await startSidecar({ dataDir, appOrigin });
  let api = apiClient(velmd);
  const library = () => api('GET', '/api/v1/library');
  const boardNamed = async (title) => (await library()).boards.find((board) => board.title === title);

  const alpha = await api('POST', '/api/v1/boards', 'Alpha', 'text/plain');
  const beta = await api('POST', '/api/v1/boards', 'Beta', 'text/plain');

  const page = await openPage(cdp);
  const hostUrl = (server) =>
    `${appOrigin}/host.html#${encodeURIComponent(JSON.stringify({ apiBase: server.base, token: server.token, theme: 'light', files: 'host' }))}`;

  await step('hosted: the library says velm:ready', async () => {
    await navigate(page, hostUrl(velmd));
    const gpu = await run(page, `if (!navigator.gpu) return 'no navigator.gpu'; return (await navigator.gpu.requestAdapter()) ? 'an adapter' : 'no adapter';`);
    console.log(`     WebGPU here: ${gpu}`);
    await until('velm:ready', () => run(page, `return hostLog.some((m) => m.type === 'velm:ready' && m.page === 'library');`), { timeout: 30000 });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    libraryFootprint = gpuFootprint();
    const fatal = await run(page, `return hostLog.filter((m) => m.type === 'velm:error');`);
    check(fatal.length === 0, `errors: ${JSON.stringify(fatal)}`);
  });

  await step('hosted: both boards are listed, light, with no sign-in or server controls', async () => {
    await until('two cards', () => run(page, `return ['Alpha', 'Beta'].every((t) => cellOf(t));`));
    const look = await run(page, `
      const doc = velmDoc();
      const visible = (id) => { const node = doc.getElementById(id); return Boolean(node && !node.hidden && node.offsetParent); };
      return { theme: doc.documentElement.dataset.velmTheme, change: visible('velm-change'), forget: visible('velm-forget') };`);
    check(look.theme === 'light', `theme ${look.theme}`);
    check(!look.change && !look.forget, `server controls shown: ${JSON.stringify(look)}`);
  });

  await step('hosted: velm:set-theme switches the library live', async () => {
    await run(page, `hostSend('velm:set-theme', { theme: 'dark' }); return true;`);
    await until('dark', () => run(page, `return velmDoc().documentElement.dataset.velmTheme === 'dark';`));
    await screenshot(page, 'hosted-library-dark');
  });

  await step('hosted: a new folder, through the + and its dialog', async () => {
    check(await run(page, `const add = velmDoc().querySelector('.velm-lib-add'); if (!add) return false; add.click(); return true;`), 'no + button');
    await submitDialog(page, { value: 'Projects' });
    await until('the folder on the server', async () => (await library()).spaces.some((space) => space.name === 'Projects'));
    await until('the folder in the sidebar', () => run(page, `return Boolean(byText(velmDoc(), '.velm-lib-space', 'Projects'));`));
  });

  await step('hosted: star a board with its star', async () => {
    check(await run(page, `const cell = cellOf('Alpha'); cell.querySelector('.velm-lib-star-btn').click(); return true;`), 'no star');
    await until('Alpha starred', async () => (await boardNamed('Alpha')).starred === true);
  });

  await step('hosted: move a board to a folder, through its menu', async () => {
    await menuOn(page, 'Alpha', 'Move to folder…');
    await submitDialog(page, { choice: 'Projects' });
    await until('Alpha in Projects', async () => (await boardNamed('Alpha')).space === 'Projects');
  });

  await step('hosted: rename a board', async () => {
    await menuOn(page, 'Beta', 'Rename…');
    await submitDialog(page, { value: 'Beta two' });
    await until('the new title', async () => Boolean(await boardNamed('Beta two')));
    await until('the card renamed', () => run(page, `return Boolean(cellOf('Beta two'));`));
  });

  await step('hosted: duplicate, delete, restore, delete, empty Recently deleted', async () => {
    await menuOn(page, 'Beta two', 'Duplicate');
    const copy = await until('the copy', () => boardNamed('Beta two copy'));
    await until('the copy listed', () => run(page, `return Boolean(cellOf('Beta two copy'));`));
    await menuOn(page, 'Beta two copy', 'Delete');
    await until('the copy trashed', async () => (await boardNamed('Beta two copy')).trashed !== null);
    await scope(page, 'Recently deleted');
    await until('the copy in Recently deleted', () => run(page, `return Boolean(cellOf('Beta two copy'));`));
    await menuOn(page, 'Beta two copy', 'Restore');
    await until('the copy restored', async () => (await boardNamed('Beta two copy')).trashed === null);
    await scope(page, 'All boards');
    await until('the copy back in All boards', () => run(page, `return Boolean(cellOf('Beta two copy'));`));
    await menuOn(page, 'Beta two copy', 'Delete');
    await until('the copy trashed again', async () => (await boardNamed('Beta two copy')).trashed !== null);
    await scope(page, 'Recently deleted');
    check(
      await until('the empty button', () => run(page, `const b = byText(velmDoc(), 'button', 'Empty Recently deleted'); if (!b) return false; b.click(); return true;`)),
      'no empty button',
    );
    await submitDialog(page, {});
    await until('the copy gone for good', async () => !(await library()).boards.some((board) => board.id === copy.id));
    await scope(page, 'All boards');
  });

  let tabBooted = false;
  await step('hosted: a click opens the board in a tab, which reports its state', async () => {
    check(await run(page, `cellOf('Alpha').querySelector('.velm-lib-card').click(); return true;`), 'no card');
    await until('a tab', () => run(page, `return velmWindow().velmShell.tabs.length === 1;`));
    const state = await until('the tab to settle', () =>
      run(page, `const tab = velmWindow().velmShell.tabs[0]; return tab.state === 'ready' || tab.state === 'failed' ? tab.state : false;`),
      { timeout: 60000 });
    const report = await run(page, `const w = tabWindow(0); return w && w.velmReports ? { boot: w.velmReports.boot(), theme: w.velmReports.theme() } : null;`);
    console.log(`     tab: ${state}, ${JSON.stringify(report)}`);
    const posted = await run(page, `return hostLog.filter((m) => m.type === 'velm:state').at(-1);`);
    check(
      posted && posted.page === 'board' && posted.board && posted.board.id === alpha.id && posted.board.title === 'Alpha',
      `last velm:state ${JSON.stringify(posted)}`,
    );
    if (state === 'ready') {
      tabBooted = true;
      check(report && report.theme && report.theme.startsWith('dark'), `tab theme ${JSON.stringify(report)}`);
      // Sync is live through the token-carrying, cross-origin fetch, and an edit gets there.
      await until('sync live', () => run(page, `return frontWindow().velmReports.sync().startsWith('live');`), { timeout: 20000 });
      // …and the board's bar says so, which is what a person sees.
      await until('the bar saying Live', () => run(page, `const n = frontWindow().document.querySelector('.velm-chrome-sync-word'); return n ? n.textContent === 'Live' || n.textContent : false;`).then((v) => v === true), { timeout: 5000 });
      check(await run(page, `return paste('hello from the e2e test');`), 'the paste was not taken');
      await until('the edit on the server', async () => (await boardNamed('Alpha')).items >= 1, { timeout: 15000 });
      // ⌘C then ⌘V on the board: the copy carries the words and this tab's marker, and the
      // paste that finds the marker is the items themselves.
      const copied = await run(page, `
        const w = frontWindow();
        const data = new w.DataTransfer();
        const copy = new w.ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true });
        w.document.dispatchEvent(copy);
        if (!copy.defaultPrevented) return 'the copy was not taken';
        const words = data.getData('text/plain');
        const again = new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
        w.document.dispatchEvent(again);
        return again.defaultPrevented ? words : 'the paste was not taken';`);
      check(copied === 'hello from the e2e test', `copy and paste: ${copied}`);
      await until('the pasted copy on the server', async () => (await boardNamed('Alpha')).items >= 2, { timeout: 15000 });
    } else {
      const error = await run(page, `return hostLog.filter((m) => m.type === 'velm:error').at(-1);`);
      check(error && error.fatal === false, `a failed tab must report fatal:false, got ${JSON.stringify(error)}`);
      console.log(`     (the board did not boot here — ${JSON.stringify(error)}; WebGPU is checked in a headed run)`);
    }
    await screenshot(page, 'hosted-board-tab');
  });

  await step('hosted: the theme reaches an open board live', async () => {
    await run(page, `hostSend('velm:set-theme', { theme: 'light' }); return true;`);
    await until('the tab light', () => run(page, `const w = tabWindow(0); return w.document.documentElement.dataset.velmTheme === 'light';`));
    if (tabBooted) {
      await until('the canvas light', () => run(page, `return tabWindow(0).velmReports.theme().startsWith('light');`));
    }
    await screenshot(page, 'hosted-board-light');
  });

  await step('hosted: a fitted board clears the islands, and the zoom reads in CSS pixels', async () => {
    if (!tabBooted) {
      console.log('     (skipped: the board did not boot here)');
      return;
    }
    // Where the fitted board's content lands, in the tab's CSS pixels, beside every island.
    const measure = `
      const w = frontWindow();
      const view = JSON.parse(w.velmReports.view());
      const box = w.document.querySelector('canvas').getBoundingClientRect();
      const [cx, cy] = view.centre;
      const [x, y, cw, ch] = view.content;
      const scale = view.zoom / view.ratio;
      const left = box.left + box.width / 2 + (x - cx) * scale;
      const top = box.top + box.height / 2 + (y - cy) * scale;
      const board = { left, top, right: left + cw * scale, bottom: top + ch * scale };
      const islands = [];
      for (const el of w.document.querySelectorAll('.velm-chrome, .velm-chrome-view, .velm-tools, .velm-find, .velm-inspect-toggle')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && w.getComputedStyle(el).visibility !== 'hidden') {
          islands.push({ name: el.className, left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        }
      }
      const readout = w.document.querySelector('.velm-chrome-view')?.textContent || '';
      return { view, box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom }, board, islands,
        fields: w.velmReports.camera().split(' ').map(Number), readout };`;
    const frames = `await new Promise((done) => frontWindow().requestAnimationFrame(() => frontWindow().requestAnimationFrame(done)));`;
    let lastCss = null;
    for (const ratio of [1, 2]) {
      await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: ratio, mobile: false }, page.sessionId);
      // No `resize` fires for a change of density alone: the frame loop has to notice it.
      await until(`the canvas at ${ratio}x`, () => run(page, `
        const v = frontWindow().velmReports.view();
        return v.startsWith('{') && JSON.parse(v).ratio === ${ratio}
          && JSON.parse(v).viewport[0] === Math.round(frontWindow().document.querySelector('canvas').getBoundingClientRect().width * ${ratio});`));
      await run(page, `${frames} return true;`);
      const before = await run(page, `return frontWindow().velmReports.camera();`);
      if (lastCss !== null) {
        // The board keeps the size it had on the page when the screen's density changes.
        const css = Number(before.split(' ')[3]);
        check(Math.abs(css - lastCss) < 1e-4 * lastCss, `the zoom a person reads went from ${lastCss} to ${css} at ${ratio}x`);
      }
      check(await run(page, `
        const fit = frontWindow().document.querySelector('button[aria-label="Zoom to fit"]');
        if (!fit) return false;
        fit.click();
        return true;`), 'the board has no Zoom to fit button');
      await run(page, `${frames} return true;`);
      const m = await run(page, measure);
      lastCss = m.fields[3];
      check(m.view.content, 'the board has no content to fit');
      // The zoom a person reads is the camera's divided by the device-pixel ratio.
      check(m.fields.length === 4, `camera_report has ${m.fields.length} fields: ${before}`);
      check(Math.abs(m.fields[3] - m.fields[0] / ratio) < 1e-5, `css zoom ${m.fields[3]} at ${ratio}x for device zoom ${m.fields[0]}`);
      check(Math.abs(m.view.cssZoom - m.view.zoom / ratio) < 1e-9, JSON.stringify(m.view));
      // Inside the canvas less the islands' reach, and over none of them.
      const slack = 1;
      check(m.view.inset >= 56, `the fit inset is ${m.view.inset} CSS px, less than an island's reach`);
      check(m.board.left >= m.box.left + m.view.inset - slack && m.board.right <= m.box.right - m.view.inset + slack
        && m.board.top >= m.box.top + m.view.inset - slack && m.board.bottom <= m.box.bottom - m.view.inset + slack,
        `the fitted board ${JSON.stringify(m.board)} is not inside ${JSON.stringify(m.box)} less ${m.view.inset}`);
      check(m.islands.length >= 2, `found the islands ${JSON.stringify(m.islands)}`);
      for (const island of m.islands) {
        const overlaps = island.left < m.board.right - slack && island.right > m.board.left + slack
          && island.top < m.board.bottom - slack && island.bottom > m.board.top + slack;
        check(!overlaps, `the fitted board ${JSON.stringify(m.board)} is under ${JSON.stringify(island)}`);
      }
      // The readout a person sees is `chrome.js`'s (VWEB), from the 4th field: the same at any
      // density, formatted as `percent()` there formats it.
      const value = m.fields[3] * 100;
      const expected = `${value < 9.95 ? value.toFixed(1) : String(Math.round(value))}%`;
      await until(`the readout saying ${expected} at ${ratio}x`, () =>
        run(page, `const n = frontWindow().document.querySelector('.velm-chrome-zoom'); return Boolean(n) && n.textContent.trim() === ${JSON.stringify(expected)};`),
        { timeout: 5000 });
      console.log(`     ${ratio}x: zoom ${m.fields[0].toFixed(4)} device, ${m.fields[3].toFixed(4)} css; readout "${expected}"; ${m.islands.length} islands clear`);
      await screenshot(page, `hosted-fit-${ratio}x`);
    }
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, page.sessionId);
    await until('the canvas back at 1x', () => run(page, `const v = frontWindow().velmReports.view(); return v.startsWith('{') && JSON.parse(v).ratio === 1;`));
  });

  await step('hosted: the bundle carries Inter\'s licence beside the fonts', async () => {
    const licence = await run(page, `
      const answer = await fetch('/velm/fonts/OFL.txt');
      return { status: answer.status, text: await answer.text() };`);
    check(licence.status === 200, `fonts/OFL.txt answered ${licence.status}`);
    check(licence.text.includes('SIL Open Font License') && licence.text.includes('Inter'), licence.text.slice(0, 200));
  });

  await step('hosted: an export is handed to a host that saves files (velm:save-file)', async () => {
    const outcome = await run(page, `
      const w = frontWindow();
      const blob = new w.Blob(['<svg/>'], { type: 'image/svg+xml' });
      const detail = { name: '../My board.svg', type: 'image/svg+xml', blob };
      const event = new w.CustomEvent('velm:save-file', { detail, cancelable: true });
      w.dispatchEvent(event);
      if (!event.defaultPrevented) return 'not taken';
      return String(await detail.saving);`);
    check(outcome === 'true', `saving answered ${outcome}`);
    const saved = await run(page, `return savedFiles;`);
    check(saved.length === 1, JSON.stringify(saved));
    check(saved[0].name === 'My board.svg' && saved[0].mime === 'image/svg+xml' && saved[0].text === '<svg/>', JSON.stringify(saved[0]));
    // A cancelled save answers false; a failed one rejects with the host's words, through the
    // shell, one line of at most 300 characters (QA-2).
    const save = (answer) => run(page, `
      saveAnswers.push(${JSON.stringify(answer)});
      const w = frontWindow();
      const detail = { name: 'b.svg', type: 'image/svg+xml', blob: new w.Blob(['<svg/>'], { type: 'image/svg+xml' }) };
      w.dispatchEvent(new w.CustomEvent('velm:save-file', { detail, cancelable: true }));
      try { return { resolved: await detail.saving }; } catch (error) { return { rejected: error.message }; }`);
    const cancelled = await save({ saved: false });
    check(cancelled.resolved === false, `a cancel: ${JSON.stringify(cancelled)}`);
    const failed = await save({ saved: false, error: '  The disk is full.  ' });
    check(failed.rejected === 'The disk is full.', `a failure: ${JSON.stringify(failed)}`);
    const long = await save({ saved: false, error: 'x'.repeat(400) });
    check(long.rejected === 'x'.repeat(300), `a long reason is cut to 300: ${JSON.stringify(long).length}`);
    const blank = await save({ saved: false, error: '   ' });
    check(blank.resolved === false, `a blank reason is a cancel: ${JSON.stringify(blank)}`);
    const odd = await save({ saved: true, error: 'ignored' });
    check(odd.resolved === true, `saved wins over a reason: ${JSON.stringify(odd)}`);
  });

  await step('hosted: velm:flush answers velm:flushed, nothing unsaved', async () => {
    await run(page, `hostSend('velm:flush', { id: 'flush-1' }); return true;`);
    const answer = await until('velm:flushed', () => run(page, `return hostLog.find((m) => m.type === 'velm:flushed' && m.id === 'flush-1') || false;`), { timeout: 10000 });
    check(answer.unsaved === false, JSON.stringify(answer));
  });

  await step('hosted: velm:open-board and velm:new-board open tabs; the library tab comes back', async () => {
    await run(page, `hostSend('velm:open-board', { id: ${JSON.stringify(beta.id)} }); return true;`);
    await until('two tabs, Beta in front', () => run(page, `const s = velmWindow().velmShell; return s.tabs.length === 2 && s.active === ${JSON.stringify(beta.id)};`));
    await run(page, `hostSend('velm:new-board', { title: 'Gamma' }); return true;`);
    const gamma = await until('Gamma on the server', () => boardNamed('Gamma'));
    await until('Gamma in front', () => run(page, `return velmWindow().velmShell.active === ${JSON.stringify(gamma.id)};`));
    await run(page, `hostSend('velm:show-library'); return true;`);
    await until('the library in front', () => run(page, `const doc = velmDoc(); return velmWindow().velmShell.active === null && !doc.getElementById('velm-library').hasAttribute('data-behind');`));
    await screenshot(page, 'hosted-tabs-library');
  });

  await step('hosted: the library search finds words inside boards, and a hit opens its board', async () => {
    const type = (words) =>
      run(page, `const f = velmDoc().getElementById('velm-search-field'); f.value = ${JSON.stringify(words)}; f.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
    await type('e2e');
    // The server may still be reading the board that was just edited: asked again until it has.
    let asked = Date.now();
    await until('a hit inside Alpha', async () => {
      const found = await run(page, `return [...velmDoc().querySelectorAll('.velm-lib-inside .velm-search-hit')].length;`);
      if (!found && Date.now() - asked > 2000) {
        asked = Date.now();
        await type('');
        await type('e2e');
      }
      return found;
    }, { timeout: 20000 });
    await run(page, `velmDoc().querySelector('.velm-lib-inside .velm-search-hit').click(); return true;`);
    await until('Alpha in front', () => run(page, `return velmWindow().velmShell.active === ${JSON.stringify(alpha.id)};`));
    await run(page, `hostSend('velm:show-library'); return true;`);
    await type('');
    await until('the search cleared', () => run(page, `return !velmDoc().querySelector('.velm-lib-inside');`));
  });

  // Shared by the next two steps: a tab by board id, and its frame.
  const tabOf = (id) => `velmWindow().velmShell.tabs.find((t) => t.id === ${JSON.stringify(id)})`;
  const frameOf = (id) =>
    `[...velmDoc().querySelectorAll('iframe.velm-tab-frame')].find((f) => new URL(f.src).searchParams.get('board') === ${JSON.stringify(id)})`;
  /** A board made through the API, unknown to the library until it is asked again. */
  let epsilon = null;

  await step('hosted: All boards in a board\'s find bar opens a hit on another board (velm:open-board)', async () => {
    if (!tabBooted) {
      console.log('     (skipped: no board booted here, so there is no find bar; WebGPU is checked in a headed run)');
      return;
    }
    const readyInFront = (id, what) =>
      until(what, () => run(page, `const t = ${tabOf(id)}; return velmWindow().velmShell.active === ${JSON.stringify(id)} && Boolean(t) && t.state === 'ready';`), { timeout: 60000 });
    // The words are on Alpha, which is closed; the search runs on Beta, in front.
    await run(page, `velmWindow().velmShell.closeTab(${JSON.stringify(alpha.id)}); return true;`);
    await until('Alpha closed', () => run(page, `return !${tabOf(alpha.id)};`));
    await run(page, `velmWindow().velmShell.activate(${JSON.stringify(beta.id)}); return true;`);
    await readyInFront(beta.id, 'Beta ready in front');
    const before = await run(page, `return velmWindow().velmShell.tabs.length;`);

    // ⌘F, *All boards*, the words: through the find bar's own controls.
    const search = `
      const w = ${frameOf(beta.id)}.contentWindow;
      const d = w.document;
      if (d.querySelector('.velm-find-panel').hidden) {
        w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true }));
      }
      if (d.querySelector('.velm-find-panel').hidden) return 'the find bar did not open';
      const all = byText(d, '.velm-find-scope-btn', 'All boards');
      if (!all || all.closest('[hidden]')) return 'no All boards';
      if (all.getAttribute('aria-checked') !== 'true') all.click();
      const input = d.querySelector('.velm-find-input');
      input.value = 'e2e';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      return 'ok';`;
    const hitOnAlpha = `
      const d = ${frameOf(beta.id)}.contentWindow.document;
      const group = [...d.querySelectorAll('.velm-search-group')]
        .find((g) => (g.querySelector('.velm-search-board-name') || {}).textContent === 'Alpha');
      return group ? group.querySelector('.velm-search-hit') : null;`;
    const searched = await run(page, search);
    check(searched === 'ok', searched);
    let asked = Date.now();
    await until('a hit on Alpha in Beta\'s find bar', async () => {
      const found = await run(page, `return Boolean((() => { ${hitOnAlpha} })());`);
      if (!found && Date.now() - asked > 2000) {
        asked = Date.now();
        await run(page, search);
      }
      return found;
    }, { timeout: 20000 });
    const press = `const hit = (() => { ${hitOnAlpha} })(); if (!hit) return false; hit.click(); return true;`;
    check(await run(page, press), 'no hit to press');

    // A new tab, in front, opened on the item and the words; no note that it could not.
    await until('Alpha in a new tab, in front', () =>
      run(page, `const s = velmWindow().velmShell; return s.active === ${JSON.stringify(alpha.id)} && s.tabs.length === ${before + 1};`));
    const address = await run(page, `const u = new URL(${frameOf(alpha.id)}.src); return { item: u.searchParams.get('item'), find: u.searchParams.get('find') };`);
    check(/^\d+@\d+$/.test(address.item || '') && address.find === 'e2e', `the new tab's address: ${JSON.stringify(address)}`);
    const note = await run(page, `const n = ${frameOf(beta.id)}.contentWindow.document.querySelector('.velm-find-note'); return n ? n.textContent : '';`);
    check(!/cannot open another board/.test(note), `Beta's find bar says: ${note}`);
    await readyInFront(alpha.id, 'Alpha ready in front');
    await until('Alpha\'s find bar open on the words', () =>
      run(page, `const d = ${frameOf(alpha.id)}.contentWindow.document; const p = d.querySelector('.velm-find-panel'); const i = d.querySelector('.velm-find-input'); return Boolean(p && !p.hidden && i && i.value === 'e2e');`),
      { timeout: 15000 });
    await screenshot(page, 'hosted-open-board-from-tab');

    // The same hit again, Alpha now open: its tab comes to the front and is told to show the
    // item and the words — no second tab, no reload. Its find bar is shut and empty first, so
    // the words it shows afterwards came with the reveal.
    await run(page, `
      const w = ${frameOf(alpha.id)}.contentWindow;
      const d = w.document;
      const input = d.querySelector('.velm-find-input');
      input.value = '';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      w.__e2eKept = true;
      w.__e2eRevealed = [];
      w.addEventListener('message', (event) => { if (event.data && event.data.type === 'velm:reveal') w.__e2eRevealed.push({ item: event.data.item, find: event.data.find }); });
      velmWindow().velmShell.activate(${JSON.stringify(beta.id)});
      return true;`);
    check(
      await run(page, `const d = ${frameOf(alpha.id)}.contentWindow.document; return d.querySelector('.velm-find-panel').hidden && d.querySelector('.velm-find-input').value === '';`),
      'Alpha\'s find bar did not shut before the second hit',
    );
    await readyInFront(beta.id, 'Beta in front again');
    if (!(await run(page, `return Boolean((() => { ${hitOnAlpha} })());`))) {
      check((await run(page, search)) === 'ok', 'searching again');
      await until('the hit again', () => run(page, `return Boolean((() => { ${hitOnAlpha} })());`), { timeout: 20000 });
    }
    check(await run(page, press), 'no hit to press the second time');
    await until('Alpha in front again', () => run(page, `return velmWindow().velmShell.active === ${JSON.stringify(alpha.id)};`));
    await until('Alpha told to show the item and the words', () =>
      run(page, `const w = ${frameOf(alpha.id)}.contentWindow; const r = w.__e2eRevealed; return r.length === 1 && r[0].item === ${JSON.stringify(address.item)} && r[0].find === 'e2e';`));
    await until('Alpha\'s find bar open on the words again, on this board', () =>
      run(page, `const d = ${frameOf(alpha.id)}.contentWindow.document; const p = d.querySelector('.velm-find-panel'); const i = d.querySelector('.velm-find-input'); const board = byText(d, '.velm-find-scope-btn', 'This board'); return Boolean(p && !p.hidden && i && i.value === 'e2e' && (!board || board.getAttribute('aria-checked') === 'true'));`),
      { timeout: 15000 });
    const after = await run(page, `return { tabs: velmWindow().velmShell.tabs.length, kept: ${frameOf(alpha.id)}.contentWindow.__e2eKept === true };`);
    check(after.tabs === before + 1 && after.kept, `fronted, not opened again: ${JSON.stringify(after)}`);

    // A board the library has not listed yet: what *Import from Miro…* asks for once it has
    // made one. The tab takes the event; the shell opens it under the asker's title.
    epsilon = await api('POST', '/api/v1/boards', 'Epsilon', 'text/plain');
    const taken = await run(page, `
      const w = ${frameOf(alpha.id)}.contentWindow;
      const event = new w.CustomEvent('velm:open-board', { cancelable: true, detail: { id: ${JSON.stringify(epsilon.id)}, title: 'Epsilon' } });
      w.dispatchEvent(event);
      return event.defaultPrevented;`);
    check(taken, 'the tab did not take the request');
    await until('Epsilon in front, under its name', () =>
      run(page, `const t = ${tabOf(epsilon.id)}; return velmWindow().velmShell.active === ${JSON.stringify(epsilon.id)} && Boolean(t) && t.title === 'Epsilon';`));
    // Nothing malformed opens anything.
    const count = await run(page, `return velmWindow().velmShell.tabs.length;`);
    await run(page, `
      const w = ${frameOf(epsilon.id)}.contentWindow;
      w.parent.postMessage({ type: 'velm:open-board', protocol: 1, id: '' }, w.location.origin);
      w.parent.postMessage({ type: 'velm:open-board', protocol: 1, id: 42 }, w.location.origin);
      return true;`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    check((await run(page, `return velmWindow().velmShell.tabs.length;`)) === count, 'a malformed request opened a tab');
    await run(page, `velmWindow().velmShell.closeTab(${JSON.stringify(epsilon.id)}); return true;`);
    await until('Epsilon closed', () => run(page, `return !${tabOf(epsilon.id)};`));
    await run(page, `hostSend('velm:show-library'); return true;`);
    await until('Epsilon listed in the library', () => run(page, `return Boolean(cellOf('Epsilon'));`), { timeout: 15000 });
  });

  await step('hosted: the host\'s 12/24-hour clock reaches the library and every tab, live; without it the language decides', async () => {
    const clocks = `return [velmDoc(), ...[...velmDoc().querySelectorAll('iframe.velm-tab-frame')].map((f) => f.contentWindow.document)]
      .map((d) => d.documentElement.getAttribute('data-velm-clock'));`;
    const everywhere = (value) => async () => {
      const seen = await run(page, clocks);
      return seen.length > 1 && seen.every((v) => v === value);
    };
    // `history.js` `clockFrom`, reading a tab's `<html>`, and the label it makes: 16:31 UTC.
    const label = (locale) => run(page, `
      const w = tabWindow(0);
      const h = await import(new URL('history.js', w.location.href).href);
      return h.timeLabel(Date.UTC(2026, 0, 1, 16, 31), { locale: ${JSON.stringify(locale)}, timeZone: 'UTC', ...h.clockFrom(w.document) });`);
    const pm = /^4:31\s?pm$/i;

    check(await everywhere(null)(), `a clock before the host named one: ${JSON.stringify(await run(page, clocks))}`);
    check(pm.test(await label('en-US')) && (await label('en-GB')) === '16:31', 'with no clock, each language its own');

    await run(page, `hostSend('velm:set-theme', { theme: 'light', clock: '24' }); return true;`);
    await until('24 everywhere (velm:set-theme)', everywhere('24'));
    const us24 = await label('en-US');
    check(us24 === '16:31', `the host's 24-hour clock over en-US: ${us24}`);

    await run(page, `hostSend('velm:init', { ...hostInit, clock: '12' }); return true;`);
    await until('12 everywhere (velm:init)', everywhere('12'));
    const gb12 = await label('en-GB');
    check(pm.test(gb12), `the host's 12-hour clock over en-GB: ${gb12}`);

    // A tab opened now is told in its own velm:init.
    if (!epsilon) epsilon = await api('POST', '/api/v1/boards', 'Epsilon', 'text/plain');
    await run(page, `hostSend('velm:open-board', { id: ${JSON.stringify(epsilon.id)} }); return true;`);
    await until('the new tab on 12', () =>
      run(page, `const f = ${frameOf(epsilon.id)}; return Boolean(f) && f.contentWindow.document.documentElement.getAttribute('data-velm-clock') === '12';`),
      { timeout: 30000 });
    await run(page, `velmWindow().velmShell.closeTab(${JSON.stringify(epsilon.id)}); return true;`);
    await until('Epsilon closed', () => run(page, `return !${tabOf(epsilon.id)};`));

    // A look without a clock: the language again, everywhere.
    await run(page, `hostSend('velm:set-theme', { theme: 'light' }); return true;`);
    await until('no clock anywhere', everywhere(null));
    check(pm.test(await label('en-US')) && (await label('en-GB')) === '16:31', 'the language decides again');
    await run(page, `hostSend('velm:show-library'); return true;`);
  });

  await step('hosted: a pasted address becomes a link card that fills itself in through velmd (links.js)', async () => {
    if (!tabBooted) {
      console.log('     (skipped: no board booted here; WebGPU is checked in a headed run)');
      return;
    }
    const site = await serveLinkPage();
    try {
      const address = `${site.base}page.html`;
      await run(page, `velmWindow().velmShell.activate(${JSON.stringify(alpha.id)}); return true;`);
      await until('Alpha ready in front', () =>
        run(page, `const t = ${tabOf(alpha.id)}; return velmWindow().velmShell.active === ${JSON.stringify(alpha.id)} && Boolean(t) && t.state === 'ready' && Boolean(frontWindow());`),
        { timeout: 60000 });
      await until('the link loop mounted', () => run(page, `const r = frontWindow().velmReports.links(); return r.mounted === true && r.live === true;`), { timeout: 15000 });
      const items = (await boardNamed('Alpha')).items;
      check(await run(page, `return paste(${JSON.stringify(address)});`), 'the paste was not taken');
      // velmd reads the page, then its picture (the card's mode draws one) and its icon.
      await until('velmd fetching the page, its picture and its icon', () =>
        ['/page.html', '/picture.png', '/icon.png'].every((wanted) => site.hits.includes(wanted)), { timeout: 20000 });
      const report = await until('the card filled in: nothing on screen lacks anything', async () => {
        const now = await run(page, `return frontWindow().velmReports.links();`);
        return now.wanting === 0 && now.asked >= 1 && now.out === 0 && now.waiting === 0 ? now : false;
      }, { timeout: 20000 });
      check(report.off === false && report.asked === 1, `the loop: ${JSON.stringify(report)}`);
      // The card and its fill reach the server; asked once, never again.
      await until('the card on the server', async () => (await boardNamed('Alpha')).items === items + 1, { timeout: 15000 });
      await run(page, `hostSend('velm:flush', { id: 'flush-links' }); return true;`);
      const flushed = await until('velm:flushed', () => run(page, `return hostLog.find((m) => m.type === 'velm:flushed' && m.id === 'flush-links') || false;`), { timeout: 10000 });
      check(flushed.unsaved === false, `after the fill: ${JSON.stringify(flushed)}`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      check(site.hits.filter((hit) => hit === '/page.html').length === 1, `the page was asked for ${site.hits.filter((hit) => hit === '/page.html').length} times`);
      await screenshot(page, 'hosted-link-card-filled');
      // Behind another tab the loop stands still, as the board's frames do; in front it runs.
      check((await run(page, `return frontWindow().velmReports.links().hidden;`)) === false, 'the loop thinks the board in front is hidden');
      await run(page, `velmWindow().velmShell.activate(${JSON.stringify(beta.id)}); return true;`);
      await until('Alpha\'s loop standing still behind Beta', () => run(page, `return ${frameOf(alpha.id)}.contentWindow.velmReports.links().hidden === true;`));
      await run(page, `velmWindow().velmShell.activate(${JSON.stringify(alpha.id)}); return true;`);
      await until('Alpha\'s loop running again in front', () => run(page, `return ${frameOf(alpha.id)}.contentWindow.velmReports.links().hidden === false;`));
    } finally {
      await site.close();
    }
  });

  await step('hosted: a hidden board gives its GPU memory back, and is drawn the moment it is shown (rest.rs)', async () => {
    if (!tabBooted) {
      console.log('     (skipped: no board booted here; WebGPU is checked in a headed run)');
      return;
    }
    // Alpha holds the link card of the step before: a picture (the card's, 0,124,247) and words.
    const board = `${frameOf(alpha.id)}.contentWindow`;
    const gpu = () => run(page, `return ${board}.velmReports.gpu();`);
    const show = (id) => run(page, `velmWindow().velmShell.activate(${JSON.stringify(id)}); return true;`);
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    /** Alpha's canvas in the host page's pixels, the drawing buffer it should have, and whether it is hidden. */
    const canvasBox = () => run(page, `
      const outer = document.getElementById('velm').getBoundingClientRect();
      const frame = ${frameOf(alpha.id)}.getBoundingClientRect();
      const w = ${board};
      const canvas = w.document.getElementById('canvas');
      const box = canvas.getBoundingClientRect();
      const view = w.velmReports.view();
      const ratio = view.startsWith('{') ? JSON.parse(view).ratio : w.devicePixelRatio;
      return { x: Math.round(outer.left + frame.left + box.left), y: Math.round(outer.top + frame.top + box.top),
        w: Math.floor(box.width), h: Math.floor(box.height),
        buffer: [Math.max(1, Math.round(box.width * ratio)), Math.max(1, Math.round(box.height * ratio))],
        hidden: canvas.style.visibility === 'hidden' };`);
    const shoot = async (name) => {
      await page.cdp.send('Page.bringToFront', {}, page.sessionId);
      await run(page, `const w = ${board}; await new Promise((done) => w.requestAnimationFrame(() => w.requestAnimationFrame(done))); return true;`);
      const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
      const bytes = Buffer.from(data, 'base64');
      const file = path.join(temp, `${name}.png`);
      fs.writeFileSync(file, bytes);
      shots.push(file);
      return decodePng(bytes);
    };
    const blue = (rgb) => Math.abs(rgb[0] - 0) <= 16 && Math.abs(rgb[1] - 124) <= 16 && Math.abs(rgb[2] - 247) <= 16;
    const within = (box, shot, each) => {
      for (let y = box.y; y < Math.min(box.y + box.h, shot.height); y++) {
        for (let x = box.x; x < Math.min(box.x + box.w, shot.width); x++) each(x, y);
      }
    };
    const resting = (now) => {
      check(String(now.canvas) === '1,1' && String(now.msaa) === '1,1', `the canvas and samples kept: ${JSON.stringify(now)}`);
      check(now.glyphPages[0] === 0 && now.glyphPages[1] === 0, `glyph pages kept: ${JSON.stringify(now)}`);
    };
    const awakeAt = (now, box) =>
      now.rest === 'awake' && String(now.canvas) === String(box.buffer) && String(now.msaa) === String(box.buffer);

    await page.cdp.send('Page.bringToFront', {}, page.sessionId);
    await show(alpha.id);
    const awake = await until('Alpha in front, its picture and words on the GPU', async () => {
      const now = await gpu();
      return now && now.rest === 'awake' && now.pictures >= 1 && now.glyphPages[0] >= 1 ? now : false;
    }, { timeout: 20000 });
    const box = await canvasBox();
    check(!box.hidden && awakeAt(awake, box), `awake: ${JSON.stringify(awake)} for a canvas of ${JSON.stringify(box)}`);
    const before = await shoot('hosted-rest-before');
    let shown = 0;
    within(box, before, (x, y) => { if (blue(before.pixel(x, y))) shown++; });
    check(shown >= 400, `the card's picture is not on screen to compare (${shown} pixels of it)`);

    // A board behind another tab. A glance (300 ms) gives nothing back; longer, it rests, and
    // it is drawn again when its tab comes back.
    await show(beta.id);
    await pause(300);
    check((await gpu()).rest === 'awake', 'rested after 300 ms hidden, inside the 2 s grace');
    await show(alpha.id);
    check(await run(page, `return ${board}.velmRestDelays(250, 4000);`) === true, 'the delays were refused');
    await show(beta.id);
    const behind = await until('Alpha resting behind Beta', async () => {
      const now = await gpu();
      return now.rest !== 'awake' ? now : false;
    }, { timeout: 5000 });
    check(behind.rest === 'resting', `asleep before it rested: ${JSON.stringify(behind)}`);
    resting(behind);
    check(behind.pictures >= 1, `the pictures went with the rest, not the sleep: ${JSON.stringify(behind)}`);
    check((await canvasBox()).hidden, 'the resting canvas is not hidden, so a moment of it could show stretched');
    await show(alpha.id);
    await until('Alpha drawn again in front', async () => awakeAt(await gpu(), box) && !(await canvasBox()).hidden, { timeout: 5000 });

    // The host hides Velm altogether (`velm:visibility`), as OBC does when its tab is left: no
    // board is drawn, and Alpha rests, then sleeps. Every other tab has long been resting, so
    // what Chrome's GPU process gives back here is Alpha's.
    await pause(2500);
    const footprints = { awake: gpuFootprint() };
    try {
      await run(page, `hostSend('velm:visibility', { visible: false }); return true;`);
      footprints.resting = await until('Alpha resting with Velm hidden', async () => {
        const now = await gpu();
        return now.rest !== 'awake' ? now : false;
      }, { timeout: 5000 }).then(async (now) => {
        check(now.rest === 'resting', `asleep before it rested: ${JSON.stringify(now)}`);
        resting(now);
        await pause(1200);
        return gpuFootprint();
      });
      const asleep = await until('Alpha asleep', async () => {
        const now = await gpu();
        return now.rest === 'asleep' ? now : false;
      }, { timeout: 8000 });
      check(asleep.pictures === 0 && asleep.pictureBytes === 0, `pictures kept asleep: ${JSON.stringify(asleep)}`);
      resting(asleep);
      await pause(1200);
      footprints.asleep = gpuFootprint();

      // The window changes size while the board sleeps: the canvas stays 1×1 until it is shown.
      // Chrome may not lay out a hidden frame until it is shown, so the frame's own `resize` is
      // also sent by hand: what matters is that one arriving now neither sizes nor wakes it.
      await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false }, page.sessionId);
      await until('the host page resized', () => run(page, `return document.getElementById('velm').getBoundingClientRect().width <= 1100;`));
      await run(page, `const w = ${board}; w.dispatchEvent(new w.Event('resize')); return true;`);
      await pause(300);
      const resized = await gpu();
      check(resized.rest === 'asleep', `a resize woke it: ${JSON.stringify(resized)}`);
      resting(resized);

      // Shown: the first frame is drawn in the same task that hears of it, at the new size.
      const woke = await run(page, `
        const w = ${board};
        const canvas = w.document.getElementById('canvas');
        const started = performance.now();
        hostSend('velm:visibility', { visible: true });
        for (;;) {
          const now = w.velmReports.gpu();
          if (now && now.rest === 'awake' && canvas.style.visibility !== 'hidden') return { ms: performance.now() - started, gpu: now };
          if (performance.now() - started > 5000) return { ms: null, gpu: now };
          await new Promise((done) => setTimeout(done, 1));
        }`);
      check(woke.ms !== null, `not drawn within 5 s of being shown: ${JSON.stringify(woke.gpu)}`);
      console.log(`     shown again after sleeping: the canvas back and drawn in ${woke.ms.toFixed(1)} ms`);
      check(woke.ms < 1000, `the first frame took ${woke.ms} ms`);
      check(woke.gpu.glyphPages[0] >= 1, `no glyph page after the first frame: ${JSON.stringify(woke.gpu)}`);
      check(woke.gpu.msaa[0] > 1 && String(woke.gpu.msaa) === String(woke.gpu.canvas), `woken at ${JSON.stringify(woke.gpu)}`);
      // At the window's new size: at once if the frame was laid out while hidden, or with the
      // `resize` it gets when it is.
      const small = await until('Alpha at the new size', async () => {
        const [now, sized] = [await gpu(), await canvasBox()];
        return sized.w <= 1100 && awakeAt(now, sized) ? { now, sized } : false;
      }, { timeout: 5000 });
      console.log(`     woken at ${woke.gpu.canvas.join('×')}; the window's new size ${small.now.canvas.join('×')}`);
    } finally {
      await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, page.sessionId);
      await run(page, `hostSend('velm:visibility', { visible: true }); const w = ${board}; if (w.velmRestDelays) w.velmRestDelays(2000, 60000); return true;`);
    }

    // Awake, a resize reaches the canvas as before; the pictures come back as they are drawn, and
    // the board looks as it did before it was hidden.
    const back = await until('Alpha at its old size, its picture back', async () => {
      const [now, sized] = [await gpu(), await canvasBox()];
      return awakeAt(now, box) && String(sized.buffer) === String(box.buffer) && now.pictures >= 1 ? now : false;
    }, { timeout: 15000 });
    check(back.glyphPages[0] >= 1, `no glyph page: ${JSON.stringify(back)}`);
    const after = await shoot('hosted-rest-after');
    footprints.again = gpuFootprint();
    let again = 0;
    let differ = 0;
    within(box, after, (x, y) => {
      const [p, q] = [before.pixel(x, y), after.pixel(x, y)];
      if (blue(q)) again++;
      if (Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2])) > 40) differ++;
    });
    console.log(`     after: ${again} of ${shown} picture pixels, ${differ} of ${box.w * box.h} pixels more than 40/255 from before`);
    const mib = (f) => (f ? `${f.total} (graphics ${f.graphics}, IOSurface ${f.surfaces})` : 'n/a');
    const frames = await run(page, `return velmDoc().querySelectorAll('iframe.velm-tab-frame').length;`);
    console.log(`     Chrome's GPU process, MiB of footprint: the library alone, before any board ${mib(libraryFootprint)}; with ${frames} board tabs, Alpha awake ${mib(footprints.awake)}; resting ${mib(footprints.resting)}; asleep ${mib(footprints.asleep)}; shown again ${mib(footprints.again)}`);
    check(again >= shown * 0.95, `the picture did not come back: ${again} of ${shown} pixels`);
    check(differ <= box.w * box.h * 0.005, `${differ} pixels differ from before it was hidden`);
  });

  await step('hosted: on a dark board explicit ink stays legible — a pen stroke, a shape\'s border — and keeps its colour in light (QA-3)', async () => {
    if (!tabBooted) {
      console.log('     (skipped: no board booted here; WebGPU is checked in a headed run)');
      return;
    }
    // Gamma is empty, so what is drawn here is alone on the canvas.
    const gamma = await boardNamed('Gamma');
    check(gamma && gamma.items === 0, `Gamma is not empty: ${JSON.stringify(gamma)}`);
    await run(page, `velmWindow().velmShell.activate(${JSON.stringify(gamma.id)}); return true;`);
    await until('Gamma ready in front', () =>
      run(page, `const t = ${tabOf(gamma.id)}; return velmWindow().velmShell.active === ${JSON.stringify(gamma.id)} && Boolean(t) && t.state === 'ready' && Boolean(frontWindow());`),
      { timeout: 60000 });
    await run(page, `hostSend('velm:set-theme', { theme: 'dark' }); return true;`);
    await until('the canvas dark', () => run(page, `return frontWindow().velmReports.theme().startsWith('dark');`));

    // Real input, through the host page and both frames.
    const box = await run(page, `
      const outer = document.getElementById('velm').getBoundingClientRect();
      const frame = ${frameOf(gamma.id)}.getBoundingClientRect();
      const canvas = frontWindow().document.getElementById('canvas').getBoundingClientRect();
      return { x: outer.left + frame.left + canvas.left, y: outer.top + frame.top + canvas.top, w: canvas.width, h: canvas.height };`);
    const across = (share) => Math.round(box.x + box.w * share);
    const down = (share) => Math.round(box.y + box.h * share);
    const mouse = (type, [x, y], buttons) =>
      page.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 }, page.sessionId);
    const drag = async (a, b) => {
      await mouse('mouseMoved', a, 0);
      await mouse('mousePressed', a, 1);
      for (let i = 1; i <= 24; i++) {
        await mouse('mouseMoved', [a[0] + ((b[0] - a[0]) * i) / 24, a[1] + ((b[1] - a[1]) * i) / 24], 1);
        await new Promise((resolve) => setTimeout(resolve, 12));
      }
      await mouse('mouseReleased', b, 0);
    };
    // ⚠ **`keyDown`, never `rawKeyDown`.** Seen in headless Chrome 158 on macOS (stable
    // 158.0.8127.108 in a probe; Chrome for Testing 158.0.8127.107 in a run): a `rawKeyDown`
    // Escape the page leaves alone opens chrome://settings/help in front, with or without a
    // native key code; a `keyDown` Escape does not. (Why is not known; a key with no characters
    // matching the app menu's first item, *About*, is a guess.) This page then goes to the
    // background, its frames stop, and the next wait for a frame never ends.
    const key = async (name, code, vk, text = undefined) => {
      const base = { key: name, code, windowsVirtualKeyCode: vk };
      await page.cdp.send('Input.dispatchKeyEvent', text ? { type: 'keyDown', ...base, text, unmodifiedText: text } : { type: 'keyDown', ...base }, page.sessionId);
      await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, page.sessionId);
    };
    /** Nothing but this run's own pages: a browser page in front would stop the board's frames. */
    const ownPagesOnly = async () => {
      const { targetInfos } = await page.cdp.send('Target.getTargets');
      const foreign = targetInfos.filter((t) => t.type === 'page' && t.url.startsWith('chrome://'));
      check(foreign.length === 0, `the input opened a browser page: ${foreign.map((t) => t.url).join(', ')}`);
    };
    const escape = () => key('Escape', 'Escape', 27);
    const pressed = (label) => run(page, `const b = frontWindow().document.querySelector('.velm-tools-btn[aria-label="${label}"]'); return Boolean(b) && b.getAttribute('aria-pressed') === 'true';`);

    // A pen stroke: the pen's own ink is #1A1D1F.
    check(await run(page, `const pen = frontWindow().document.querySelector('.velm-tools-btn[aria-label="Pen"]'); if (!pen) return false; pen.click(); return true;`), 'no pen');
    await until('the pen armed', () => pressed('Pen'));
    const stroke = { y: down(0.62), from: across(0.35), to: across(0.7) };
    await drag([stroke.from, stroke.y], [stroke.to, stroke.y]);
    await until('the stroke on the server', async () => (await boardNamed('Gamma')).items === 1, { timeout: 15000 });
    // Its selection box and toolbar sit on it: Escape leaves it alone on the canvas.
    await escape();

    // A rectangle (R), its border set to that same ink through the inspector's Border swatch.
    await key('r', 'KeyR', 82, 'r');
    await until('the shape tool armed', () => pressed('Shape'));
    const rect = { top: down(0.2), bottom: down(0.4), left: across(0.4), right: across(0.62) };
    await drag([rect.left, rect.top], [rect.right, rect.bottom]);
    await until('the shape on the server', async () => (await boardNamed('Gamma')).items === 2, { timeout: 15000 });
    await escape(); // the caret a new shape opens in; the shape stays selected
    const swatch = `frontWindow().document.querySelector('input.velm-inspect-swatch[aria-label="Border"]')`;
    await run(page, `const t = frontWindow().document.querySelector('.velm-inspect-toggle'); if (t.getAttribute('aria-pressed') !== 'true') t.click(); return true;`);
    await until('the Border swatch', () => run(page, `return Boolean(${swatch});`));
    await run(page, `const input = ${swatch}; input.value = '#1a1d1f'; input.dispatchEvent(new (frontWindow().Event)('change', { bubbles: true })); return true;`);
    // A border the document names has a Default button beside it, to put it back.
    await until('the border set', () =>
      run(page, `const input = ${swatch}; return Boolean(input) && [...input.parentElement.querySelectorAll('.velm-inspect-btn')].some((b) => b.textContent === 'Default');`));
    await run(page, `const t = frontWindow().document.querySelector('.velm-inspect-toggle'); if (t.getAttribute('aria-pressed') === 'true') t.click(); return true;`);
    await escape();
    await escape();
    // The pointer off the shape: hovered, a shape shows its connector dots.
    await mouse('mouseMoved', [across(0.15), down(0.85)], 0);

    /**
     * A line as drawn: per column, the pixel within 8 rows of `y` that stands out most from the
     * canvas `beside` it (the median of a few pixels well clear, so a grid dot is not the
     * ground), and the median column of those.
     */
    const measure = async (lines) => {
      await ownPagesOnly();
      await page.cdp.send('Page.bringToFront', {}, page.sessionId);
      check(await run(page, `return document.visibilityState === 'visible';`), 'the host page is not in front');
      await run(page, `await new Promise((done) => frontWindow().requestAnimationFrame(() => frontWindow().requestAnimationFrame(done))); return true;`);
      const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
      const shot = decodePng(Buffer.from(data, 'base64'));
      const sum = (rgb) => rgb[0] + rgb[1] + rgb[2];
      return lines.map(({ y, from, to, beside }) => {
        const columns = [];
        for (let x = from + 20; x <= to - 20; x += 4) {
          const near = beside.map((dy) => shot.pixel(x, y + dy)).sort((p, q) => sum(p) - sum(q));
          const ground = near[Math.floor(near.length / 2)];
          let best = { ratio: 1, rgb: ground, ground };
          for (let dy = -8; dy <= 8; dy++) {
            const rgb = shot.pixel(x, y + dy);
            const ratio = contrast(rgb, ground);
            if (ratio > best.ratio) best = { ratio, rgb, ground };
          }
          columns.push(best);
        }
        columns.sort((p, q) => p.ratio - q.ratio);
        return columns[Math.floor(columns.length / 2)];
      });
    };
    const lines = [
      { ...stroke, beside: [-60, -52, -44, 44, 52] },
      // The rectangle's top edge, against the canvas above it (its inside is its fill).
      { y: rect.top, from: rect.left, to: rect.right, beside: [-60, -52, -44, -36, -30] },
    ];
    const say = (mode, [pen, border]) => console.log(`     ${mode}: stroke rgb(${pen.rgb}) ${pen.ratio.toFixed(2)}:1, border rgb(${border.rgb}) ${border.ratio.toFixed(2)}:1, on rgb(${pen.ground})`);
    const ink = [26, 29, 31];
    const near = (rgb, want) => rgb.every((v, i) => Math.abs(v - want[i]) <= 6);

    const dark = await measure(lines);
    say('dark', dark);
    for (const line of dark) {
      check(line.ground.every((v) => Math.abs(v - 26) <= 6), `the ground is rgb(${line.ground}), not the bare dark canvas`);
    }
    // #1A1D1F drew 1.03:1 here (QA-3). `theme_mode::on_canvas` mirrors its HSL lightness
    // (l → 1 − l), keeping hue and saturation — per channel v − min + 255 − max, rgb(224, 227,
    // 229): a near-white with the ink's own cast. The stroke is wide enough to show it whole;
    // the hairline border is antialiased, so only its contrast is asked for.
    const mirrored = ink.map((v) => v - Math.min(...ink) + 255 - Math.max(...ink));
    check(dark[0].ratio >= 3 && near(dark[0].rgb, mirrored), `the committed stroke is rgb(${dark[0].rgb}), ${dark[0].ratio.toFixed(2)}:1; want rgb(${mirrored})`);
    check(dark[1].ratio >= 3, `the shape's #1A1D1F border is ${dark[1].ratio.toFixed(2)}:1 on the dark canvas`);
    await screenshot(page, 'hosted-ink-dark');

    await run(page, `hostSend('velm:set-theme', { theme: 'light' }); return true;`);
    await until('the canvas light', () => run(page, `return frontWindow().velmReports.theme().startsWith('light');`));
    const light = await measure(lines);
    say('light', light);
    for (const line of light) {
      check(line.ground.every((v) => v >= 235), `the ground is rgb(${line.ground}), not the light canvas`);
    }
    check(near(light[0].rgb, ink), `in light the stroke keeps its own ink, #1A1D1F: rgb(${light[0].rgb})`);
    check(light[1].ratio >= 3 && light[1].rgb.every((v, i) => v < light[1].ground[i]), `in light the border keeps its dark ink: rgb(${light[1].rgb})`);
    await screenshot(page, 'hosted-ink-light');
  });

  await step('hosted: a paste while a board opens is held, and lands once the board can take it (QA-6)', async () => {
    if (!tabBooted) {
      console.log('     (skipped: no board booted here; WebGPU is checked in a headed run)');
      return;
    }
    const held = await api('POST', '/api/v1/boards', 'Held', 'text/plain');
    const words = 'held while the board was opening';
    const inHeld = (body) => `const f = ${frameOf(held.id)}; const w = f && f.contentWindow; ${body}`;
    // tools.js answered late, as on a slow machine's cold load (QA-6 saw 400 ms): the board
    // draws, and for those seconds cannot take an edit.
    slow.set('/velm/tools.js', 3000);
    try {
      await run(page, `hostSend('velm:open-board', { id: ${JSON.stringify(held.id)} }); return true;`);
      await until('Held drawn, its editing tools not there yet', () => run(page, inHeld(`
        if (!w || !w.velmReports) return false;
        const boot = w.velmReports.boot();
        return Boolean(boot) && boot.state === 'ready' && !w.document.querySelector('.velm-tools');`)), { timeout: 60000 });
      check((await run(page, `return ${tabOf(held.id)}.state;`)) === 'loading', 'the tab said velm:ready before it could take an edit');
      check(await run(page, inHeld(`return w.velmReports.held().mode === 'holding';`)), 'nothing is holding input while the board opens');
      // A real paste event at the board, as ⌘V makes one.
      const taken = await run(page, inHeld(`
        const data = new w.DataTransfer();
        data.setData('text/plain', ${JSON.stringify(words)});
        const event = new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
        w.document.dispatchEvent(event);
        return event.defaultPrevented;`));
      check(taken, 'the paste was left to the browser: lost');
      check((await run(page, inHeld(`return w.velmReports.held();`))).size === 1, 'the paste is not held');
    } finally {
      slow.delete('/velm/tools.js');
    }
    await until('Held ready', () => run(page, `const t = ${tabOf(held.id)}; return Boolean(t) && t.state === 'ready';`), { timeout: 30000 });
    check(await run(page, inHeld(`return Boolean(w.document.querySelector('.velm-tools'));`)), 'ready went out before the tools were mounted');
    const after = await until('the hold released', () => run(page, inHeld(`const h = w.velmReports.held(); return h.mode === 'released' ? h : false;`)));
    check(after.size === 0, `still held after the release: ${JSON.stringify(after)}`);
    // The paste made its sticky, which the board pushes like any edit.
    await until('the pasted words on the server', async () => (await boardNamed('Held')).items === 1, { timeout: 20000 });
    const found = await until('found by velmd search', async () => {
      const answer = await api('GET', `/api/v1/search?q=${encodeURIComponent(words)}`);
      return answer.results.find((hit) => hit.board === held.id) || false;
    }, { timeout: 20000 });
    console.log(`     landed: ${found.where}`);
    // Nothing was said: everything held was taken.
    const line = await run(page, inHeld(`return w.document.getElementById('velm-status').textContent;`));
    check(!/could not be added|not added/.test(line), `the board says: ${line}`);
    await screenshot(page, 'hosted-held-paste');
    await run(page, `velmWindow().velmShell.closeTab(${JSON.stringify(held.id)}); return true;`);
  });

  await step('hosted: every script draws in the machine\'s own faces — Arabic, Hebrew, Japanese, Korean, Chinese, Thai, Devanagari, emoji — with no missing glyph (QA-4)', async () => {
    if (!tabBooted) {
      console.log('     (skipped: no board booted here; WebGPU is checked in a headed run)');
      return;
    }
    // A velmd built before VB2's font routes answers them 404, and the board could only draw boxes.
    const route = await fetch(`${velmd.base}api/v1/fonts?chars=${encodeURIComponent('שלום')}`, { headers: { authorization: `Bearer ${velmd.token}` } });
    check(route.status === 200, `velmd's font list answered ${route.status}: build velmd again (crates/velmd/src/fonts.rs)`);
    const samples = [
      { script: 'Arabic', text: 'مرحبا بالعالم' },
      { script: 'Hebrew', text: 'שלום עולם' },
      { script: 'Japanese', text: 'こんにちは、世界' },
      { script: 'Korean', text: '안녕하세요 세계' },
      { script: 'Chinese', text: '你好，世界' },
      { script: 'Thai', text: 'สวัสดีชาวโลก' },
      { script: 'Devanagari', text: 'नमस्ते दुनिया' },
      // A red apple and a flag: red that only a colour glyph has; a family and a skin tone,
      // each one glyph drawn from its whole sequence.
      { script: 'Emoji', text: '🍎😀👍🏽👨‍👩‍👧🇯🇵' },
    ];
    const scripts = await api('POST', '/api/v1/boards', 'Scripts', 'text/plain');
    await run(page, `hostSend('velm:set-theme', { theme: 'light' }); hostSend('velm:open-board', { id: ${JSON.stringify(scripts.id)} }); return true;`);
    await until('Scripts ready in front', () =>
      run(page, `const t = ${tabOf(scripts.id)}; return velmWindow().velmShell.active === ${JSON.stringify(scripts.id)} && Boolean(t) && t.state === 'ready' && Boolean(frontWindow());`),
      { timeout: 60000 });
    await until('the canvas light', () => run(page, `return frontWindow().velmReports.theme().startsWith('light');`));
    await until('the font loop mounted', () => run(page, `const r = frontWindow().velmReports.fonts(); return r.mounted === true && r.live === true;`), { timeout: 15000 });
    const before = await run(page, `return frontWindow().velmReports.fonts();`);
    check(before.asked === 0 && before.loaded.length === 0, `an empty board asked for fonts: ${JSON.stringify(before)}`);

    // One sticky per script, each pasted under the pointer: four across, two down.
    const box = await run(page, `
      const outer = document.getElementById('velm').getBoundingClientRect();
      const frame = ${frameOf(scripts.id)}.getBoundingClientRect();
      const canvas = frontWindow().document.getElementById('canvas').getBoundingClientRect();
      return { x: outer.left + frame.left + canvas.left, y: outer.top + frame.top + canvas.top, w: canvas.width, h: canvas.height };`);
    const spots = samples.map((sample, i) => ({
      ...sample,
      x: Math.round(box.x + box.w * [0.2, 0.4, 0.6, 0.8][i % 4]),
      y: Math.round(box.y + box.h * [0.3, 0.72][Math.floor(i / 4)]),
    }));
    const pointer = (x, y) => page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, page.sessionId);
    for (const spot of spots) {
      await pointer(spot.x, spot.y);
      check(await run(page, `return paste(${JSON.stringify(spot.text)});`), `the ${spot.script} paste was not taken`);
    }
    // A click on the empty canvas below them: the last sticky's selection goes. (The board
    // has no keyboard focus here, since nothing was clicked, so Escape would not reach it.)
    const empty = { x: Math.round(box.x + box.w * 0.5), y: Math.round(box.y + box.h * 0.92) };
    await pointer(empty.x, empty.y);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.cdp.send('Input.dispatchMouseEvent', { type, x: empty.x, y: empty.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, page.sessionId);
    }
    await until('the eight on the server', async () => (await boardNamed('Scripts')).items === samples.length, { timeout: 20000 });

    // Every block shaped with every glyph: the faces asked for, fetched once and loaded.
    const fonts = await until('every block drawn with no missing glyph', async () => {
      const r = await run(page, `const r = frontWindow().velmReports.fonts(); return { ...r, board: /^[{]/.test(r.board) ? JSON.parse(r.board) : r.board };`);
      return r.off === false && r.out === 0 && r.queued === 0 && r.loaded.length > 0 && typeof r.board === 'object' && r.board.blocks >= samples.length && r.board.missing === 0 ? r : false;
    }, { timeout: 90000 });
    const megabytes = (bytes) => (bytes / 1e6).toFixed(2);
    console.log(`     ${fonts.board.blocks} blocks, none missing; ${fonts.asked} list request${fonts.asked === 1 ? '' : 's'}, ${fonts.loaded.length} faces, ${megabytes(fonts.loaded.reduce((n, f) => n + f.bytes, 0))} MB:`);
    console.log(`     ${fonts.loaded.map((f) => `${f.family}${f.drawn ? ' (metrics; drawn by the canvas)' : ''} ${megabytes(f.bytes)} MB`).join(', ')}`);
    check(new Set(fonts.loaded.map((f) => f.id)).size === fonts.loaded.length, 'a face was fetched twice');
    check(fonts.loaded.some((f) => f.drawn), 'no colour face came as metrics for the emoji');
    check(fonts.loaded.every((f) => !f.drawn || f.bytes < 4e6), 'a colour face came whole, not as metrics');

    // On screen: ink in every sticky, and the emoji in colour.
    await until('the eight drawn, nothing selected', () => run(page, `const e = frontWindow().velmReports.edit(); return e.items === ${samples.length} && e.selected === 0;`));
    await page.cdp.send('Page.bringToFront', {}, page.sessionId);
    await run(page, `await new Promise((done) => frontWindow().requestAnimationFrame(() => frontWindow().requestAnimationFrame(done))); return true;`);
    const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
    const shot = decodePng(Buffer.from(data, 'base64'));
    fs.writeFileSync(path.join(temp, 'hosted-scripts.png'), Buffer.from(data, 'base64'));
    shots.push(path.join(temp, 'hosted-scripts.png'));
    for (const spot of spots) {
      let ink = 0;
      let red = 0;
      for (let y = spot.y - 110; y <= spot.y + 110; y += 1) {
        for (let x = spot.x - 95; x <= spot.x + 95; x += 1) {
          const [r, g, b] = shot.pixel(x, y);
          if (r + g + b < 300) ink += 1;
          if (r > 180 && g < 90 && b < 90) red += 1;
        }
      }
      console.log(`     ${spot.script}: ${ink} dark pixels, ${red} red`);
      check(ink >= 40 || spot.script === 'Emoji', `no ink where the ${spot.script} sticky is`);
      if (spot.script === 'Emoji') check(red >= 40, `the emoji are not in colour (${red} red pixels)`);
      else check(red < 10, `red in the ${spot.script} sticky (${red} pixels)`);
    }
    await run(page, `velmWindow().velmShell.closeTab(${JSON.stringify(scripts.id)}); return true;`);
  });

  await step('hosted: the host\'s locale decides how Han without kana or Hangul is drawn: the browser\'s (Chinese for en-US), Japanese for ja-JP, and back', async () => {
    if (!tabBooted) {
      console.log('     (skipped: no board booted here; WebGPU is checked in a headed run)');
      return;
    }
    // Kanji only: nothing in the words says which language they are in.
    const kanji = '直骨東京';
    const facesFor = async (chars) => {
      const answer = await api('GET', `/api/v1/fonts?chars=${encodeURIComponent(chars)}`);
      return answer.faces.map((face) => face.id).sort().join(',');
    };
    // What velmd's desktop shaper draws each reading in. One face for both (a machine with a
    // single CJK font) leaves nothing to tell apart on screen.
    const twoFaces = (await facesFor(kanji)) !== (await facesFor(`${kanji}の`));

    const board = await api('POST', '/api/v1/boards', 'Kanji', 'text/plain');
    await run(page, `hostSend('velm:set-theme', { theme: 'light' }); hostSend('velm:open-board', { id: ${JSON.stringify(board.id)} }); return true;`);
    await until('Kanji ready in front', () =>
      run(page, `const t = ${tabOf(board.id)}; return velmWindow().velmShell.active === ${JSON.stringify(board.id)} && Boolean(t) && t.state === 'ready' && Boolean(frontWindow());`),
      { timeout: 60000 });
    await until('the font loop mounted', () => run(page, `const r = frontWindow().velmReports.fonts(); return r.mounted === true && r.live === true;`), { timeout: 15000 });
    const fonts = () => run(page, `const r = frontWindow().velmReports.fonts(); return { ...r, board: /^[{]/.test(r.board) ? JSON.parse(r.board) : r.board };`);
    const locale = () => run(page, `return { ...frontWindow().velmReports.locale(), browser: frontWindow().navigator.language };`);
    const first = await locale();
    console.log(`     the browser's language: ${first.browser}; the host named none`);
    check(first.host === null && first.applied === first.browser, `the locale applied: ${JSON.stringify(first)}`);
    const expected = /^ja/i.test(first.browser) ? 'japanese' : /^ko/i.test(first.browser) ? 'korean' : 'chinese';
    check((await fonts()).board.lang === expected, `Han is not read as ${expected} by ${first.browser}`);
    // Whether naming Japanese should change what is on screen here.
    const switching = twoFaces && expected !== 'japanese';

    const box = await run(page, `
      const outer = document.getElementById('velm').getBoundingClientRect();
      const frame = ${frameOf(board.id)}.getBoundingClientRect();
      const canvas = frontWindow().document.getElementById('canvas').getBoundingClientRect();
      return { x: outer.left + frame.left + canvas.left, y: outer.top + frame.top + canvas.top, w: canvas.width, h: canvas.height };`);
    const centre = { x: Math.round(box.x + box.w / 2), y: Math.round(box.y + box.h / 2) };
    const mouse = (type, x, y) =>
      page.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 }, page.sessionId);
    await mouse('mouseMoved', centre.x, centre.y);
    check(await run(page, `return paste(${JSON.stringify(kanji)});`), 'the paste was not taken');
    // Off the sticky: its selection goes, so only the words differ between the pictures.
    const empty = { x: centre.x, y: Math.round(box.y + box.h * 0.92) };
    await mouse('mouseMoved', empty.x, empty.y);
    await mouse('mousePressed', empty.x, empty.y);
    await mouse('mouseReleased', empty.x, empty.y);
    await until('the sticky drawn, nothing selected', () => run(page, `const e = frontWindow().velmReports.edit(); return e.items === 1 && e.selected === 0;`));

    /** The loop at rest: nothing out or waiting, every block with every glyph. */
    const settled = (more = () => true) => until('the font loop at rest, no missing glyph', async () => {
      const r = await fonts();
      return r.off === false && r.out === 0 && r.queued === 0 && typeof r.board === 'object' && r.board.missing === 0 && r.board.blocks >= 1 && more(r) ? r : false;
    }, { timeout: 60000 });
    /** The sticky's pixels, after two frames. */
    const picture = async () => {
      await page.cdp.send('Page.bringToFront', {}, page.sessionId);
      await run(page, `await new Promise((done) => frontWindow().requestAnimationFrame(() => frontWindow().requestAnimationFrame(done))); return true;`);
      const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
      const shot = decodePng(Buffer.from(data, 'base64'));
      const pixels = [];
      for (let y = centre.y - 110; y <= centre.y + 110; y += 1) {
        for (let x = centre.x - 95; x <= centre.x + 95; x += 1) pixels.push(shot.pixel(x, y));
      }
      return { pixels, png: Buffer.from(data, 'base64') };
    };
    const differing = (a, b) => a.pixels.filter((p, i) => Math.max(...p.map((v, c) => Math.abs(v - b.pixels[i][c]))) > 40).length;
    const ids = (r) => r.loaded.map((face) => face.id);
    const keep = (name, shot) => {
      const file = path.join(temp, `${name}.png`);
      fs.writeFileSync(file, shot.png);
      shots.push(file);
    };

    const before = await settled((r) => r.loaded.length >= 1);
    const asBrowser = await picture();
    keep('hosted-kanji-browser', asBrowser);
    console.log(`     ${expected}: ${before.loaded.map((face) => face.family).join(', ')}`);

    // The host names Japanese: through the shell to every tab, live.
    await run(page, `hostSend('velm:set-theme', { theme: 'light', locale: 'ja-JP' }); return true;`);
    await until('the tab told ja-JP', async () => {
      const now = await locale();
      return now.host === 'ja-JP' && now.applied === 'ja-JP';
    });
    await until('Han read as Japanese', async () => (await fonts()).board.lang === 'japanese');
    const japanese = await settled((r) => !switching || r.loaded.some((face) => !ids(before).includes(face.id)));
    const asJapanese = await picture();
    keep('hosted-kanji-japanese', asJapanese);
    const changed = differing(asBrowser, asJapanese);
    console.log(`     japanese: ${japanese.loaded.map((face) => face.family).join(', ')}; ${changed} pixels changed`);
    if (switching) {
      check(changed >= 200, `the kanji look the same in Japanese (${changed} pixels changed)`);
    } else {
      console.log('     (one face for both readings here, or the browser is Japanese already: nothing to tell apart)');
    }

    // A look without a locale: the browser's language again, and the first picture back.
    await run(page, `hostSend('velm:set-theme', { theme: 'light' }); return true;`);
    await until('the tab back on the browser\'s language', async () => {
      const now = await locale();
      return now.host === null && now.applied === now.browser;
    });
    await until(`Han read as ${expected} again`, async () => (await fonts()).board.lang === expected);
    const after = await settled();
    const back = await picture();
    const drift = differing(asBrowser, back);
    console.log(`     back: ${drift} pixels differ from the first picture; ${after.loaded.length} faces, ${after.asked} list requests`);
    check(drift <= 20, `the kanji did not come back as they were (${drift} pixels differ)`);
    check(after.loaded.length === japanese.loaded.length, 'going back fetched another face');
    await run(page, `velmWindow().velmShell.closeTab(${JSON.stringify(board.id)}); return true;`);
  });

  await step('hosted: Import from Miro opens the desktop\'s four-step panel', async () => {
    check(await run(page, `const b = velmDoc().getElementById('velm-import-open'); if (!b || b.hidden) return false; b.click(); return true;`), 'no Import from Miro button');
    await until('the panel', () => run(page, `const p = velmDoc().getElementById('velm-import'); return Boolean(p && !p.hidden && p.querySelector('.velm-import-steps'));`));
    await screenshot(page, 'hosted-import-panel');
  });

  await step('hosted: closing a tab with its button', async () => {
    const before = await run(page, `return velmWindow().velmShell.tabs.length;`);
    // Gamma's, by name: the steps above move tabs around, and Beta must stay open for the
    // reload and the restart below.
    check(await run(page, `
      const tab = [...velmDoc().querySelectorAll('.velm-tab')].find((node) => (node.querySelector('.velm-tab-title') || {}).textContent === 'Gamma');
      if (!tab) return false;
      tab.querySelector('.velm-tab-close').click();
      return true;`), 'no Gamma tab');
    await until('one tab fewer', () => run(page, `return velmWindow().velmShell.tabs.length === ${before - 1};`));
    check(!(await run(page, `return velmWindow().velmShell.tabs.some((t) => t.title === 'Gamma');`)), 'Gamma still open');
  });

  await step('hosted: a reload brings the tabs back', async () => {
    const before = await run(page, `return velmWindow().velmShell.tabs.map((t) => t.id);`);
    await run(page, `velmWindow().velmShell.activate(${JSON.stringify(beta.id)}); return true;`);
    await navigate(page);
    await until('ready again', () => run(page, `return hostLog.some((m) => m.type === 'velm:ready' && m.page === 'library');`), { timeout: 30000 });
    await until('the same tabs', () => run(page, `return JSON.stringify(velmWindow().velmShell.tabs.map((t) => t.id)) === ${JSON.stringify(JSON.stringify(before))};`));
    check(await run(page, `return velmWindow().velmShell.active === ${JSON.stringify(beta.id)};`), 'Beta not in front after reload');
  });

  await step('hosted: velmd restarts on a new port and token; the library and the tab follow', async () => {
    await until('the tab ready', () => run(page, `const t = velmWindow().velmShell.tabs.find((x) => x.id === ${JSON.stringify(beta.id)}); return t && (t.state === 'ready' || t.state === 'failed');`), { timeout: 60000 });
    await stopVelmd(velmd.child);
    velmd = await startSidecar({ dataDir, appOrigin });
    api = apiClient(velmd);
    await api('POST', '/api/v1/boards', 'Delta', 'text/plain');
    await run(page, `hostInit.apiBase = ${JSON.stringify(velmd.base)}; hostInit.token = ${JSON.stringify(velmd.token)}; hostSend('velm:init', hostInit); return true;`);
    await run(page, `hostSend('velm:show-library'); return true;`);
    await until('Delta listed', () => run(page, `return Boolean(cellOf('Delta'));`), { timeout: 15000 });
    if (tabBooted) {
      // The board that was open across the restart pushes to the new port with the new token.
      await run(page, `velmWindow().velmShell.activate(${JSON.stringify(beta.id)}); return true;`);
      await until('Beta in front', () => run(page, `return Boolean(frontWindow() && frontWindow().velmReports);`), { timeout: 30000 });
      check(await run(page, `return paste('after the restart');`), 'the paste was not taken');
      await until('the edit on the new server', async () => (await boardNamed('Beta two')).items >= 1, { timeout: 20000 });
      await run(page, `hostSend('velm:flush', { id: 'flush-2' }); return true;`);
      const answer = await until('velm:flushed after the restart', () => run(page, `return hostLog.find((m) => m.type === 'velm:flushed' && m.id === 'flush-2') || false;`), { timeout: 10000 });
      check(answer.unsaved === false, JSON.stringify(answer));
    }
  });

  await step('hosted: the token is in no address and no storage', async () => {
    const found = await run(page, `
      const token = hostInit.token;
      const places = [];
      const look = (win, name) => {
        if (win.location.href.includes(token)) places.push(name + ' location');
        for (const store of ['sessionStorage', 'localStorage']) {
          const s = win[store];
          for (let i = 0; i < s.length; i++) if ((s.getItem(s.key(i)) || '').includes(token)) places.push(name + ' ' + store);
        }
        for (const node of win.document.querySelectorAll('[src],[href]')) {
          if ((node.getAttribute('src') || node.getAttribute('href') || '').includes(token)) places.push(name + ' ' + node.tagName);
        }
      };
      look(velmWindow(), 'library');
      velmDoc().querySelectorAll('iframe.velm-tab-frame').forEach((frame, i) => look(frame.contentWindow, 'tab ' + i));
      return places;`);
    check(found.length === 0, `the token is in: ${found.join(', ')}`);
  });

  await step('hosted: velmd answers health without the token and refuses everything else', async () => {
    const health = await fetch(`${velmd.base}api/v1/health`);
    check(health.ok, `health without the token: ${health.status}`);
    for (const route of ['api/v1/boards', 'api/v1/library', 'api/v1/search?q=hello']) {
      const bare = await fetch(`${velmd.base}${route}`);
      check(bare.status === 401, `${route} without the token: ${bare.status}`);
      const wrong = await fetch(`${velmd.base}${route}`, { headers: { authorization: `Bearer ${'0'.repeat(64)}` } });
      check(wrong.status === 401, `${route} with a wrong token: ${wrong.status}`);
      const right = await fetch(`${velmd.base}${route}`, { headers: { authorization: `Bearer ${velmd.token}` } });
      check(right.ok, `${route} with the token: ${right.status}`);
    }
  });

  await stopVelmd(velmd.child);
}

async function standaloneRun(cdp) {
  const dataDir = path.join(temp, 'standalone');
  fs.mkdirSync(dataDir);
  const velmd = await startStandalone({ dataDir, web: bundle });
  const api = apiClient(velmd);
  await api('POST', '/api/v1/boards', 'Solo', 'text/plain');
  const page = await openPage(cdp);

  await step('standalone: the library lists the board, theme from the system', async () => {
    await navigate(page, `${velmd.base}boards.html?debug=1`);
    await until('the card', () => run(page, `return Boolean(cellOf('Solo'));`), { timeout: 30000 });
    const theme = await run(page, `return document.documentElement.dataset.velmTheme;`);
    check(theme === 'light' || theme === 'dark', `theme ${theme}`);
  });

  await step('standalone: a click opens a tab on the same origin', async () => {
    check(await run(page, `return velmWindow().velmShell.library.inTabs;`), 'not in tabs on a same-origin server');
    await run(page, `cellOf('Solo').querySelector('.velm-lib-card').click(); return true;`);
    const state = await until('the tab to settle', () =>
      run(page, `const tab = velmShell.tabs[0]; return tab && (tab.state === 'ready' || tab.state === 'failed') ? tab.state : false;`),
      { timeout: 60000 });
    const report = await run(page, `const w = tabWindow(0); return w && w.velmReports ? w.velmReports.boot() : null;`);
    console.log(`     tab: ${state}, ${JSON.stringify(report)}`);
    await screenshot(page, 'standalone-tab');
  });

  await stopVelmd(velmd.child);
}

// ── export ───────────────────────────────────────────────────────────────────

/**
 * An export that has to ask for faces: a board whose only Arabic is in a table's cell and whose
 * only Japanese is in a chart's categories, opened by a page that never has either on screen.
 *
 * A sidecar velmd serves the bundle itself here — a sidecar is the only velmd that serves the
 * machine's faces (`crates/velmd/src/fonts.rs`) — so the board page is the top document and its
 * module can be asked directly. The export is `web/export.js`'s own `exportPng`, the pipeline
 * the dialog runs; only the reports are read beside it.
 */
/** A Miro board id as its clipboard writes it: eight big-endian bytes, base64. */
function miroBoardId(id) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(id));
  return bytes.toString('base64');
}

const miroWidget = (type, id, json) => ({ id, type: 14, widgetData: { type, json } });

/** What Miro puts on the clipboard as `text/html` for `objects` copied from board `id`. */
function miroClipboard(id, objects) {
  const payload = JSON.stringify({ boardId: miroBoardId(id), version: 2, data: { objects } });
  const shifted = Buffer.from(payload, 'utf8').map((byte) => (byte - 197) & 0xff);
  return `<span data-meta="&lt;--(miro-data-v1)${Buffer.from(shifted).toString('base64')}(/miro-data-v1)--&gt;"></span>`;
}

/** A Miro sticky, on frame `parent` (the frame's index among the objects) when given. */
const miroSticky = (id, x, y, text, parent = null) => miroWidget('sticker', id, {
  _position: { offsetPx: { x, y }, schema: parent === null ? 'canvasOffsetPx' : 'parentOffsetPx' },
  ...(parent === null ? {} : { _parent: { index: parent } }),
  size: { width: 199, height: 228 }, text: `<p>${text}</p>`, style: '{"sbc":16775070}',
});

async function exportRun(cdp) {
  const dataDir = path.join(temp, 'export');
  fs.mkdirSync(dataDir);
  const velmd = await startSidecar({ dataDir, web: bundle });
  const api = apiClient(velmd);
  const page = await openPage(cdp);
  await page.cdp.send('Page.bringToFront', {}, page.sessionId);
  /** `run`, with `m` the page's own module: the very instance the board draws with. */
  const ask = (body) => run(page, `const m = await import('/vellum_web.js'); ${body}`);
  const open = async (id, camera = '') => {
    await navigate(page, `${velmd.base}index.html?board=${encodeURIComponent(id)}&token=${velmd.token}&debug=1&theme=light${camera}`);
    return until('the board to boot', async () => {
      const boot = await run(page, `return window.velmReports ? velmReports.boot() : null;`);
      return boot && boot.state !== 'starting' ? boot : false;
    }, { timeout: 60000 });
  };
  const click = async (x, y) => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      const pressed = type === 'mousePressed';
      const moved = type === 'mouseMoved';
      await page.cdp.send('Input.dispatchMouseEvent', {
        type, x, y, button: moved ? 'none' : 'left', buttons: pressed ? 1 : 0, clickCount: moved ? 0 : 1,
      }, page.sessionId);
    }
  };
  const onCanvas = async (x, y) => {
    const hit = await run(page, `const n = document.elementFromPoint(${x}, ${y});
      return n ? (n.id === 'canvas' ? true : n.tagName + '.' + String(n.className)) : 'nothing';`);
    check(hit === true, `(${x}, ${y}) is not on the canvas but on ${hit}`);
  };
  const edits = () => run(page, `return velmReports.edit();`);
  const fonts = () => run(page, `return velmReports.fonts();`);

  /** `velm_widget_describe`: the lone selected widget's reading, or `null`. */
  const describe = () => ask(`const r = m.velm_widget_describe();
    return r && r !== 'null' && r !== 'busy' ? JSON.parse(r) : null;`);
  /** Arms `tool`, clicks at (x, y) on bare board, and answers the new widget's reading. */
  const place = async (tool, x, y) => {
    // The board says ready once it has drawn; `tools.js` turns editing on after that, and until
    // it has, the viewer ignores an armed tool and a click places nothing.
    await until('editing on', async () => (await edits()).editing === true);
    await onCanvas(x, y);
    check(await ask(`return m.set_tool(${JSON.stringify(tool)});`), `the ${tool} tool would not arm`);
    const before = (await edits()).items;
    await click(x, y);
    let seen = null;
    await until(`the ${tool}, placed and selected`, async () => {
      seen = await edits();
      return seen.items === before + 1 && seen.selected === 1;
    }).catch(async (error) => {
      await screenshot(page, `export-place-${tool}`).catch(() => {});
      throw new Error(`${error.message}; ${before} item(s) before the click, then ${JSON.stringify(seen)}`);
    });
    return until(`the ${tool} to describe`, async () => {
      const d = await describe();
      return d && d.kind === tool ? d : false;
    });
  };
  /** One edit to the selected widget, as its panel sends it. */
  const edit = async (d, op) => {
    const said = await ask(`return m.velm_widget_edit(${JSON.stringify(JSON.stringify({ ...op, scene: d.scene }))});`);
    check(said === '', `${op.op}: ${said}`);
  };

  /**
   * `exportPng` as the dialog runs it, a PNG of the whole board at 1× on white, with what each
   * tile drew read in the draw's own task — the next screen frame drops whatever is off screen.
   * Answers the reports summed over the tiles, what the export said of its words, and the picture.
   */
  const exportPng = async (name) => {
    const answer = await ask(`
      const io = await import('/export.js');
      const tiles = [];
      const mod = {
        ...m,
        velm_raster_render: (index) => {
          const said = m.velm_raster_render(index);
          if (said === '') tiles.push({ widgets: m.velm_widget_font_report(), drawn: m.velm_font_report() });
          return said;
        },
      };
      const { blob, glyphs } = await io.exportPng(mod, { scope: 'board', scale: 1, background: 'white' }, { win: window });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
      return { tiles, glyphs: glyphs || null, png: btoa(binary) };`);
    const png = Buffer.from(answer.png, 'base64');
    const file = path.join(temp, `${name}.png`);
    fs.writeFileSync(file, png);
    shots.push(file);
    const kinds = ['table', 'chart', 'mindmap', 'kanban'];
    const sum = { tiles: answer.tiles.length, blocks: 0, missing: 0 };
    for (const kind of kinds) sum[kind] = { labels: 0, missing: 0 };
    check(sum.tiles > 0, 'the export drew no tile');
    for (const tile of answer.tiles) {
      check(/^[{]/.test(tile.widgets) && /^[{]/.test(tile.drawn), `a tile's reports could not be read: ${JSON.stringify(tile)}`);
      const widgets = JSON.parse(tile.widgets);
      const drawn = JSON.parse(tile.drawn);
      for (const kind of kinds) {
        sum[kind].labels += widgets[kind].labels;
        sum[kind].missing += widgets[kind].missing;
      }
      sum.blocks += drawn.blocks;
      sum.missing += drawn.missing;
    }
    return { sum, glyphs: answer.glyphs, picture: decodePng(png) };
  };

  /** `exportVector` as the dialog runs it: the file, what it said of its words, and the PDF report. */
  const exportVector = async (format) => {
    const answer = await ask(`
      const io = await import('/export.js');
      const background = ${JSON.stringify(format === 'pdf' ? 'white' : 'none')};
      const { blob, glyphs } = await io.exportVector(m, { format: ${JSON.stringify(format)}, scope: 'board', background, fonts: true }, { win: window });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
      const report = typeof m.velm_export_report === 'function' ? JSON.parse(m.velm_export_report()) : null;
      return { glyphs: glyphs || null, report, file: btoa(binary) };`);
    const bytes = Buffer.from(answer.file, 'base64');
    const file = path.join(temp, `export-${format}-${shots.length}.${format}`);
    fs.writeFileSync(file, bytes);
    shots.push(file);
    return { glyphs: answer.glyphs, report: answer.report, bytes };
  };

  /** A tab of the board far from everything on it, which asks for no face until an export does. */
  const FAR = '&zoom=1&cx=-60000&cy=-60000';
  const openFar = async (id) => {
    const reader = await open(id, FAR);
    check(reader.state === 'ready', `the board did not open: ${JSON.stringify(reader)}`);
    await until('everything on the board', async () => (await edits()).items === 7, { timeout: 20000 });
    const [, cx, cy] = String(await run(page, `return velmReports.camera();`)).split(' ').map(Number);
    check(Math.abs(cx + 60000) < 1 && Math.abs(cy + 60000) < 1, `the camera is not where the address put it: ${cx}, ${cy}`);
    await until('the font loop', async () => {
      const r = await fonts();
      return r.mounted === true && r.live === true && r.off === false;
    }, { timeout: 15000 });
    // Several of the loop's ticks, for anything on screen to have asked.
    await sleep(1200);
    const quiet = await fonts();
    check(quiet.asked === 0 && quiet.queued === 0 && quiet.out === 0 && quiet.loaded.length === 0,
      `the page asked for faces with nothing on screen: ${JSON.stringify(quiet)}`);
  };

  const arabic = 'مرحبا بالعالم';
  const thai = 'สวัสดีครับ';
  // Kana: Japanese whatever the locale (Han alone may be read as Chinese).
  const japanese = ['とうきょう', 'おおさか', 'きょうと', 'なごや'];
  const stickies = [`${arabic} 🍎🎉`, `東京へようこそ ${thai} 🚀`];
  let board = null;

  await step('export: a fresh board — Arabic, Japanese, Thai and emoji in a table, a chart, a mind map, a kanban board and two stickies on a frame — written by one tab', async () => {
    const route = await fetch(`${velmd.base}api/v1/fonts?chars=${encodeURIComponent('م')}`, { headers: { authorization: `Bearer ${velmd.token}` } });
    check(route.status === 200, `velmd's font list answered ${route.status}: build velmd again (crates/velmd/src/fonts.rs)`);
    // The frame and its stickies through velmd's Miro import: a sticky filed on a frame, which
    // a PDF needs, with no drag. Auto-fitted, so an SVG's sizes depend on the faces.
    const html = miroClipboard('-1234567890123456789', [
      miroWidget('frame', 0, { _position: { offsetPx: { x: 0, y: 0 }, schema: 'canvasOffsetPx' }, width: 900, height: 600, text: 'Plan' }),
      miroSticky(1, 180, 200, stickies[0], 0),
      miroSticky(2, 480, 200, stickies[1], 0),
    ]);
    const made = await api('POST', `/api/v1/import?title=${encodeURIComponent('Export scripts')}`, html, 'text/html; charset=utf-8');
    check(made && made.id && made.items === 3, `the import made ${JSON.stringify(made)}`);

    // One page load writes the widgets, far from the frame. It draws them too, and asks for
    // their faces; every later load is a new module with Inter alone, as a tab that never
    // showed them is.
    const writer = await open(made.id, '&zoom=0.5&cx=3000&cy=400');
    if (writer.state !== 'ready') {
      check(writer.code === 'no-webgpu', `the board did not open: ${JSON.stringify(writer)}`);
      console.log('     (skipped: no WebGPU in this browser)');
      return;
    }
    await until('the palette', async () => {
      const tools = String(await ask(`return m.tools_available();`)).split(' ');
      return ['table', 'chart', 'mindmap', 'kanban'].every((tool) => tools.includes(tool));
    });
    const table = await place('table', 300, 220);
    await edit(table, { op: 'cell_text', row: 1, col: 0, text: arabic });
    await edit(table, { op: 'cell_text', row: 1, col: 1, text: thai });
    await edit(table, { op: 'cell_text', row: 2, col: 0, text: `${japanese[0]} 🍣` });
    const chart = await place('chart', 980, 220);
    for (const [index, name] of japanese.entries()) await edit(chart, { op: 'category_name', index, name });
    const map = await place('mindmap', 300, 600);
    const root = map.nodes.find((node) => node.depth === 0);
    const branch = map.nodes.find((node) => node.depth === 1);
    check(root && branch, `the mind map has no root or branch: ${JSON.stringify(map.nodes)}`);
    await edit(map, { op: 'rename_node', node: root.id, text: `แผนงาน 🚀` });
    await edit(map, { op: 'rename_node', node: branch.id, text: `${japanese[1]}の計画` });
    const kanban = await place('kanban', 980, 600);
    const [lane] = kanban.columns;
    check(lane && lane.cards.length > 0, `the kanban board has no card: ${JSON.stringify(kanban.columns)}`);
    await edit(kanban, { op: 'rename_column', column: lane.id, title: 'قيد التنفيذ' });
    await edit(kanban, { op: 'rename_card', card: lane.cards[0].id, label: `🍎 ${japanese[2]} ส้ม` });
    // Off them all, until nothing is selected; then every edit on the server.
    await onCanvas(640, 690);
    await until('nothing selected', async () => {
      if ((await edits()).selected === 0) return true;
      await click(640, 690);
      return false;
    }, { every: 300 });
    await until('every edit on the server', async () => (await run(page, `return velmReports.push();`)) === 'clean', { timeout: 20000 });
    board = made;
  });

  /**
   * Every problem a step finds, said together: a build without the fix (`--dist` of one) fails
   * on what the file shows (NO GLYPHs, pixels, `?`) as well as on what it says of itself.
   */
  const problems = () => {
    const found = [];
    return {
      expect: (ok, message) => { if (!ok) found.push(message); },
      end: () => { if (found.length) throw new Error(found.join('\n')); },
    };
  };
  /** A step the next ones do not need: its failure is counted, and the run goes on. */
  const independent = (name, run) => step(name, run).catch(() => {});

  await independent('export: the FIRST PNG of a tab that never showed the words fetches every face first: no NO GLYPH in any tile, and the pixels of a second export', async () => {
    if (!board) return;
    const { expect, end } = problems();
    await openFar(board.id);
    const first = await exportPng('export-fonts-first');
    console.log(`     first export: ${JSON.stringify(first.sum)}; words: ${JSON.stringify(first.glyphs)}`);
    for (const kind of ['table', 'chart', 'mindmap', 'kanban']) {
      expect(first.sum[kind].labels > 0, `the export laid out no ${kind} words: ${JSON.stringify(first.sum[kind])}`);
      expect(first.sum[kind].missing === 0, `the first export's ${kind} measured ${first.sum[kind].missing} NO GLYPH(s)`);
    }
    expect(first.sum.blocks > 0, 'the first export drew no block');
    expect(first.sum.missing === 0, `the first export drew ${first.sum.missing} NO GLYPH(s) in its blocks`);
    const glyphs = first.glyphs || {};
    expect(glyphs.checked === true, `this build's export does not look at its words first: ${JSON.stringify(first.glyphs)}`);
    expect(glyphs.waited === true, `the export did not wait for any face: ${JSON.stringify(first.glyphs)}`);
    expect(glyphs.boxes === '', `the export says these are boxes: ${JSON.stringify(first.glyphs)}`);

    // Every script's face, fetched before the export drew: nothing was ever on screen here.
    const facesFor = async (chars) =>
      new Set((await api('GET', `/api/v1/fonts?chars=${encodeURIComponent(chars)}`)).faces.map((face) => face.id));
    const loaded = new Set((await fonts()).loaded.map((face) => face.id));
    for (const [script, chars] of [['Arabic', arabic], ['Japanese', japanese.join('')], ['Thai', thai], ['emoji', '🍎']]) {
      const ids = await facesFor(chars);
      expect(ids.size > 0, `velmd lists no face for ${script} here`);
      expect([...ids].some((id) => loaded.has(id)), `no ${script} face had been fetched when the export finished`);
    }

    const second = await exportPng('export-fonts-second');
    console.log(`     second export: ${JSON.stringify(second.sum)}`);
    const [one, two] = [first.picture, second.picture];
    if (one.width === two.width && one.height === two.height) {
      // Changed: more than 40 of 255 apart in a channel. Any: apart at all, which is said too.
      let changed = 0;
      let any = 0;
      for (let y = 0; y < two.height; y += 1) {
        for (let x = 0; x < two.width; x += 1) {
          const [a, b] = [one.pixel(x, y), two.pixel(x, y)];
          const apart = Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
          if (apart > 0) any += 1;
          if (apart > 40) changed += 1;
        }
      }
      console.log(`     ${two.width}×${two.height}; ${changed} pixels changed from the first export (${any} differ at all)`);
      expect(changed === 0, `the first export is not the picture a tab with every face draws (${changed} pixels changed)`);
    } else {
      expect(false, `the two pictures differ in size: ${one.width}×${one.height}, ${two.width}×${two.height}`);
    }
    end();
  });

  await independent('export: the first SVG and the first PDF of a fresh tab are byte for byte those of a tab that showed every word, and the PDF draws no box', async () => {
    if (!board) return;
    const { expect, end } = problems();
    await openFar(board.id);
    const svgFirst = await exportVector('svg');
    await openFar(board.id);
    const pdfFirst = await exportVector('pdf');
    // Every sticky line holds a character no font the writer embeds has, so none may be set as
    // text (where it comes out as `?` or `.notdef` boxes): the page streams show nothing.
    const text = pdfFirst.bytes.toString('latin1');
    const shows = (text.match(/\) Tj\b/g) || []).length;
    expect(shows === 0, `the PDF sets ${shows} line(s) as text that its font cannot draw`);
    expect(svgFirst.glyphs && svgFirst.glyphs.checked === true && svgFirst.glyphs.boxes === '', `the SVG's words: ${JSON.stringify(svgFirst.glyphs)}`);
    expect(pdfFirst.glyphs && pdfFirst.glyphs.checked === true && pdfFirst.glyphs.boxes === '', `the PDF's words: ${JSON.stringify(pdfFirst.glyphs)}`);
    const report = pdfFirst.report || {};
    expect(report.lines > 0, `the PDF drew no line itself: ${JSON.stringify(pdfFirst.report)}`);
    expect(report.boxes === 0, `the PDF's own lines hold NO GLYPHs: ${JSON.stringify(pdfFirst.report)}`);
    expect((text.match(/\/Subtype \/Image/g) || []).length >= (report.lines || 1), 'a pictured line is not in the file');
    // And its words over each picture, so the file can be searched, selected and copied: each
    // pictured line set invisibly (rendering mode 3, a marked-content sequence of its own), and
    // every character of the stickies named by an invisible font's one-byte `/ToUnicode` codes.
    const invisible = (text.match(/\/Span BMC\s+q\s+BT\s+3 Tr\b/g) || []).length;
    expect(invisible >= report.lines, `the PDF sets ${invisible} invisible line(s) over ${report.lines} picture(s)`);
    const named = new Set();
    for (const [, hex] of text.matchAll(/^<[0-9A-F]{2}> <((?:[0-9A-F]{4})+)>$/gm)) {
      named.add(String.fromCharCode(...hex.match(/.{4}/g).map((unit) => parseInt(unit, 16))));
    }
    const unnamed = [...stickies.join('')].filter((ch) => ch.trim() && !named.has(ch));
    expect(unnamed.length === 0, `no invisible glyph says ${JSON.stringify(unnamed)}`);

    // The truth: the frame on screen, every face its words need fetched by the canvas itself.
    const truth = await open(board.id, '&zoom=0.5&cx=450&cy=300');
    check(truth.state === 'ready', `the board did not open: ${JSON.stringify(truth)}`);
    await until('the stickies drawn with every face', async () => {
      const r = await fonts();
      const drawn = typeof r.board === 'string' && r.board.startsWith('{') ? JSON.parse(r.board) : null;
      return r.out === 0 && r.queued === 0 && r.loaded.length > 0 && drawn && drawn.blocks >= 2 && drawn.missing === 0;
    }, { timeout: 60000 });
    const svgTruth = await exportVector('svg');
    const pdfTruth = await exportVector('pdf');
    expect(!svgTruth.glyphs || svgTruth.glyphs.boxes === '', `the tab that showed the words has boxes in its SVG: ${JSON.stringify(svgTruth.glyphs)}`);
    expect(!pdfTruth.glyphs || pdfTruth.glyphs.boxes === '', `the tab that showed the words has boxes in its PDF: ${JSON.stringify(pdfTruth.glyphs)}`);
    const firstDiff = (a, b) => {
      for (let at = 0; at < Math.max(a.length, b.length); at += 1) if (a[at] !== b[at]) return at;
      return -1;
    };
    const svgAt = firstDiff(svgFirst.bytes, svgTruth.bytes);
    expect(svgAt === -1, `the first SVG is not the one a tab with the faces writes; first difference at byte ${svgAt}: `
      + `${JSON.stringify(svgFirst.bytes.toString('utf8', Math.max(0, svgAt - 60), svgAt + 60))} vs ${JSON.stringify(svgTruth.bytes.toString('utf8', Math.max(0, svgAt - 60), svgAt + 60))}`);
    const pdfAt = firstDiff(pdfFirst.bytes, pdfTruth.bytes);
    expect(pdfAt === -1, `the first PDF is not the one a tab with the faces writes; first difference at byte ${pdfAt} of ${pdfFirst.bytes.length}/${pdfTruth.bytes.length}`);
    console.log(`     SVG ${svgFirst.bytes.length} bytes, PDF ${pdfFirst.bytes.length} bytes with ${report.lines} line(s) drawn as pictures and ${shows} set as text`);
    end();
  });

  await independent('export: with every font request failing, as offline, the PNG is written and the toast names the boxed characters and why, in the error tone', async () => {
    if (!board) return;
    const { expect, end } = problems();
    // Every request for a face fails as one made offline does.
    const failed = [];
    const listener = (message) => {
      if (message.sessionId !== page.sessionId || message.method !== 'Fetch.requestPaused') return;
      failed.push(message.params.request.url);
      page.cdp.send('Fetch.failRequest', { requestId: message.params.requestId, errorReason: 'InternetDisconnected' }, page.sessionId)
        .catch(() => {});
    };
    page.cdp.listeners.add(listener);
    await page.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/v1/fonts*', requestStage: 'Request' }] }, page.sessionId);
    try {
      await openFar(board.id);
      // What the board says, as `say()` writes it: the line and its tone. (`?debug=1`, which
      // `velmReports` needs, shows the raw line rather than the toast `status.js` makes of it.)
      await run(page, `
        window.__save = { names: [] };
        window.addEventListener('velm:save-file', (event) => {
          window.__save.names.push(event.detail.name);
          event.preventDefault();
          event.detail.saving = Promise.resolve(true);
        });
        window.__said = [];
        const line = document.getElementById('velm-status');
        new MutationObserver(() => window.__said.push({ text: line.textContent, tone: line.dataset.velmTone || '' }))
          .observe(line, { childList: true, characterData: true, subtree: true, attributes: true });
        window.velmExport.open({ scope: 'board' });
        return true;`);
      await until('the export dialog', () => run(page, `return Boolean(document.querySelector('dialog.velm-io-dialog[open] input[type=radio][value=png]'));`));
      await run(page, `const dialog = document.querySelector('dialog.velm-io-dialog[open]');
        dialog.querySelector('input[type=radio][value=png]').click();
        dialog.querySelector('.velm-io-btn[data-kind=primary]').click();
        return true;`);
      // Watched until the dialog closes: what its progress line said while it was open.
      let waiting = null;
      await until('the dialog to close', async () => {
        const seen = await run(page, `const dialog = document.querySelector('dialog.velm-io-dialog[open]');
          if (!dialog) return { open: false };
          const words = dialog.querySelector('.velm-io-progress .velm-io-meta');
          return { open: true, words: words ? words.textContent : '' };`);
        if (seen.open && !waiting && /Fetching fonts/.test(seen.words)) waiting = seen.words;
        return !seen.open;
      }, { timeout: 60000, every: 50 });
      console.log(`     the dialog: ${JSON.stringify(waiting)}`);
      expect(waiting, 'the dialog never said it was fetching fonts');
      let heard = [];
      const toast = await until('the board to say what it exported', async () => {
        heard = await run(page, `return window.__said;`);
        return heard.find((said) => /^Exported /.test(said.text)) || false;
      }, { timeout: 20000 }).catch((error) => {
        throw new Error(`${error.message}; the board said ${JSON.stringify(heard)}`);
      });
      console.log(`     said (${toast.tone || 'plain'}): ${toast.text}`);
      const names = await run(page, `return window.__save.names;`);
      expect(names.length === 1 && /\.png$/.test(names[0]), `the PNG was not handed to be saved: ${JSON.stringify(names)}`);
      expect(toast.tone === 'error', `not said as a failure: ${JSON.stringify(toast)}`);
      expect(toast.text.startsWith(`Exported ${names[0]}.`), `the file's own sentence is missing: ${toast.text}`);
      expect(/show as empty boxes, because their fonts could not be fetched from the Velm server: /.test(toast.text), `the boxes and their reason are not said: ${toast.text}`);
      expect(/[\u0600-\u06ff]/.test(toast.text), `the Arabic is not named: ${toast.text}`);
      expect(failed.some((url) => url.includes('/api/v1/fonts?')), `no font request was made: ${JSON.stringify(failed)}`);
    } finally {
      page.cdp.listeners.delete(listener);
      await page.cdp.send('Fetch.disable', {}, page.sessionId);
    }
    end();
  });

  await stopVelmd(velmd.child);
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const chrome = await launchChrome();
  try {
    if (!args.only || args.only === 'hosted') await hostedRun(chrome.cdp);
    if (!args.only || args.only === 'standalone') await standaloneRun(chrome.cdp);
    if (!args.only || args.only === 'export') await exportRun(chrome.cdp);
  } catch {
    /* reported by `step`; the diagnostics follow */
  } finally {
    for (const page of pages) {
      for (const line of page.exceptions) console.log(`# exception: ${line}`);
      for (const line of page.security) console.log(`# security: ${line}`);
      for (const line of page.console) console.log(`# console: ${line}`);
      for (const line of page.network) console.log(`# network: ${line}`);
      if (page.exceptions.length || page.security.length) failures += 1;
    }
    // Asked to close first, which ends its helpers with it; then waited for: its profile is
    // removed next, and Chrome writes to it until it has gone.
    await Promise.race([chrome.cdp.send('Browser.close').catch(() => {}), sleep(5000)]);
    chrome.cdp.close();
    await endChild(chrome.child);
  }
}

/**
 * Removes the run's folder. A helper of Chrome's (its network service) can still write into the
 * profile for a moment after the browser has gone, and `rmSync`'s own retries need not walk the
 * tree again, so each try here is a whole `rmSync`.
 */
async function removeTemp() {
  for (let tries = 1; ; tries += 1) {
    try {
      fs.rmSync(temp, { recursive: true, force: true });
      return;
    } catch (error) {
      if (tries >= 40) throw error;
      await sleep(250);
    }
  }
}

try {
  await main();
} finally {
  await Promise.all([...children].map((child) => endChild(child, 2000)));
  for (const server of servers) server.close();
  if (args.keep) {
    console.log(`# kept: ${temp}`);
    for (const shot of shots) console.log(`# screenshot: ${shot}`);
  } else {
    try {
      await removeTemp();
    } catch (error) {
      console.log(`# could not remove ${temp}: ${error.code || error.message}`);
    }
  }
}
console.log(failures ? `# ${failures} failed` : '# all passed');
process.exitCode = failures ? 1 : 0;
