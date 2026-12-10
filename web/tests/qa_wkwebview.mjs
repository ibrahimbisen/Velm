#!/usr/bin/env node
// QA-VELM: the Velm web client in a real WKWebView, as Open Bot Code's Tauri shell runs it on
// macOS — the bundle served from a custom-scheme origin (`tauri://localhost`) and framed
// same-origin by a host page that speaks Open Bot Code's half of protocol 1, against a real
// velmd sidecar with a token. Also the same page over loopback (`http://localhost:<port>`, Tauri's
// development origin) and with the CSP header protocol.md §1 names.
//
//   node web/tests/qa_wkwebview.mjs --velmd <velmd> [--dist web/dist] [--temp <dir>] [--keep]
//                                   [--only tauri,export,vd,loopback,csp,fps] [--fps-seconds 5]
//                                   [--obc <open-bot-code clone>] [--store ephemeral|persistent]
//
// `--obc` adds the run `vd`: Open Bot Code's own host code (velm-frame.ts, velm-embed-protocol.ts,
// velm-theme.ts of the Velm tab, bundled with that clone's esbuild from `qa_obc_host.ts`) and its
// real brand tokens (packages/brand/src/tokens*.css) in place of the hand-written host page.
//
// Needs macOS (WKWebView), `swiftc`, a built bundle and a built velmd. The Swift driver
// (`qa_wkdriver.swift`, beside this file) is compiled into the temp folder on first use.
// Only temporary folders are used (velmd gets a scratch HOME and data folder); the window is
// nearly transparent, ignores the mouse, never activates, and closes at the end.
//
// Each step prints `ok`, `FAIL` (an expectation not met) or `BUG` (a known, filed defect
// reproduced: see docs/embed/qa-velm.md). A step that fails does not stop the run. The exit code
// is 1 when any step FAILs; BUG steps do not change it unless `--strict`.

import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

// ── arguments ────────────────────────────────────────────────────────────────

const args = { velmd: null, dist: path.join(REPO, 'web', 'dist'), temp: null, keep: false, only: null, fpsSeconds: 5, strict: false, driverSource: path.join(HERE, 'qa_wkdriver.swift'), obc: null, store: 'ephemeral' };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--velmd') args.velmd = process.argv[++i];
  else if (a === '--dist') args.dist = path.resolve(process.argv[++i]);
  else if (a === '--temp') args.temp = path.resolve(process.argv[++i]);
  else if (a === '--keep') args.keep = true;
  else if (a === '--strict') args.strict = true;
  else if (a === '--only') args.only = new Set(process.argv[++i].split(','));
  else if (a === '--fps-seconds') args.fpsSeconds = Number(process.argv[++i]);
  else if (a === '--driver-source') args.driverSource = path.resolve(process.argv[++i]);
  else if (a === '--obc') args.obc = path.resolve(process.argv[++i]);
  else if (a === '--store') args.store = process.argv[++i];
  else throw new Error(`unknown argument ${a}`);
}
if (process.platform !== 'darwin') { console.error('qa_wkwebview: macOS only (WKWebView).'); process.exit(2); }
if (!args.velmd) args.velmd = path.join(process.env.CARGO_TARGET_DIR || path.join(REPO, 'target'), 'debug', 'velmd');
for (const [what, file] of [['velmd', args.velmd], ['the bundle', path.join(args.dist, 'boards.html')], ['the driver source', args.driverSource]]) {
  if (!fs.existsSync(file)) { console.error(`qa_wkwebview: ${what} is not at ${file}.`); process.exit(2); }
}
const wants = (name) => !args.only || args.only.has(name);

const temp = fs.mkdtempSync(path.join(args.temp || os.tmpdir(), 'velm-qa-wk-'));
const results = [];
const children = new Set();
const servers = new Set();

// ── small helpers ────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

class KnownBug extends Error {
  constructor(id, message) { super(`${id}: ${message}`); this.bug = id; }
}

async function step(run, name, body) {
  const began = Date.now();
  const entry = { run, name, status: 'ok', ms: 0, notes: [] };
  results.push(entry);
  const note = (text) => { entry.notes.push(text); console.log(`     ${text}`); };
  try {
    await body(note);
    entry.ms = Date.now() - began;
    console.log(`ok   [${run}] ${name} (${entry.ms} ms)`);
  } catch (error) {
    entry.ms = Date.now() - began;
    entry.status = error instanceof KnownBug ? 'bug' : 'fail';
    entry.error = String(error && error.message ? error.message : error);
    console.log(`${entry.status === 'bug' ? 'BUG ' : 'FAIL'} [${run}] ${name}\n     ${entry.error.split('\n').slice(0, 4).join('\n     ')}`);
  }
  return entry;
}

// ── the WKWebView driver ─────────────────────────────────────────────────────

function compileDriver() {
  const out = path.join(temp, 'qa_wkdriver');
  execFileSync('swiftc', ['-O', '-o', out, args.driverSource, '-framework', 'AppKit', '-framework', 'WebKit'], { stdio: 'inherit' });
  return out;
}

class WK {
  static async start({ driver, root, scheme = 'tauri', size = '1280x800', downloads = null, openPanel = null, csp = null }) {
    const argv = ['--root', root, '--scheme', scheme, '--size', size, '--store', args.store];
    if (downloads) argv.push('--downloads', downloads);
    if (openPanel) argv.push('--open-panel', openPanel);
    if (csp) argv.push('--csp', csp);
    const child = spawn(driver, argv, { stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    child.on('exit', () => children.delete(child));
    const wk = new WK(child);
    await wk.waitEvent((e) => e.event === 'started', 20000);
    return wk;
  }

  constructor(child) {
    this.child = child;
    this.serial = 0;
    this.waiting = new Map();
    this.events = [];
    this.watchers = new Set();
    child.stderr.on('data', () => {});
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && this.waiting.has(msg.id)) {
        const w = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        clearTimeout(w.timer);
        if (msg.ok) w.resolve(msg.value === undefined ? msg : msg.value);
        else w.reject(new Error(`${w.op}: ${msg.error}${msg.line ? ` (line ${msg.line})` : ''}`));
        return;
      }
      if (msg.event) {
        this.events.push(msg);
        for (const watcher of [...this.watchers]) watcher(msg);
      }
    });
    this.exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
  }

  send(op, fields = {}, timeout = 30000) {
    this.serial += 1;
    const id = this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${op} timed out after ${timeout} ms`)); }, timeout);
      this.waiting.set(id, { resolve, reject, timer, op });
      this.child.stdin.write(JSON.stringify({ id, op, ...fields }) + '\n');
    });
  }

  waitEvent(test, timeout = 15000) {
    const found = this.events.find(test);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.watchers.delete(watch); reject(new Error('event timed out')); }, timeout);
      const watch = (e) => { if (test(e)) { clearTimeout(timer); this.watchers.delete(watch); resolve(e); } };
      this.watchers.add(watch);
    });
  }

  load(url) { return this.send('load', { url }, 60000); }
  reload() { return this.send('reload', {}, 60000); }
  eval(body, timeout = 30000) { return this.send('eval', { body }, timeout); }
  mouse(events, every = 0) { return this.send('mouse', { events, every }, 30000 + events.length * every); }
  key(key, code, mods = []) { return this.send('key', { key, code, mods }); }
  snapshot(file) { return this.send('snapshot', { path: file }, 30000); }
  pid() { return this.send('pid'); }
  /** Answer `path` (e.g. `/velm/tools.js`) `ms` late: a slower machine or a cold cache. */
  slow(path, ms) { return this.send('slow', { path, ms }); }
  drag(phase, fields = {}) { return this.send('drag', { phase, ...fields }); }
  async quit() {
    try { await this.send('quit', {}, 3000); } catch { /* gone */ }
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 3000);
    await this.exited;
    clearTimeout(timer);
  }
}

// Mac virtual key codes for the keys the steps type.
const KEYS = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46, escape: 53 };

// ── velmd, the host page, and the bundle ─────────────────────────────────────

// Open Bot Code's palettes (packages/brand/src/tokens.css, tokens-light.css) as velm-theme.ts reads them.
const OBC_DARK = { canvas: '#1a1a1a', surface: '#212121', raised: '#242424', border: '#333335', text: '#ffffff', muted: '#979797', accent: '#007cf7', accentText: '#42a0ff', onAccent: '#ffffff', danger: '#fd2f3b' };
const OBC_LIGHT = { canvas: '#f5f5f6', surface: '#ffffff', raised: '#fcfcfc', border: '#e3e3e6', text: '#141414', muted: '#6b6b70', accent: '#007cf7', accentText: '#0064c8', onAccent: '#ffffff', danger: '#e8222d' };
const OBC_FONT = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

// Open Bot Code's half of protocol 1, as `velm-frame.ts` / `velm-session.ts` speak it: no `allow`
// on the iframe, `apiBase` = the bare origin of velmd, colours and font in every init, no `files`.
const HOST_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>QA host (Open Bot Code-like)</title>
<link rel="icon" href="data:,">
<style>html,body{margin:0;height:100%;background:#1a1a1a;overflow:hidden}iframe{border:0;display:block;width:100%;height:100%}</style>
<iframe id="velm" title="Velm"></iframe>
<script>
  const config = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  const frame = document.getElementById('velm');
  window.hostLog = [];
  window.savedFiles = [];
  window.hostInit = { token: config.token, apiBase: config.apiBase, theme: config.theme, colors: config.colors, font: config.font };
  if (config.files) hostInit.files = config.files;
  window.hostSend = (type, fields = {}) => frame.contentWindow.postMessage({ ...fields, type, protocol: 1 }, location.origin);
  addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.protocol !== 1) return;
    const copy = { ...data, at: Math.round(performance.now()) };
    if (copy.bytes) copy.bytes = '[' + copy.bytes.byteLength + ' bytes]';
    hostLog.push(copy);
    if (data.type === 'velm:hello') hostSend('velm:init', hostInit);
    if (data.type === 'velm:save-file') {
      const bytes = new Uint8Array(data.bytes);
      const hex = [...bytes.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const view = new DataView(data.bytes);
      const png = hex === '89504e470d0a1a0a' ? { width: view.getUint32(16), height: view.getUint32(20) } : null;
      savedFiles.push({ name: data.name, mime: data.mime, size: bytes.byteLength, hex, png, head: new TextDecoder().decode(bytes.slice(0, 64)), text: /svg|csv|text/.test(data.mime) && bytes.byteLength < 2000000 ? new TextDecoder().decode(bytes) : null, at: Math.round(performance.now()) });
      hostSend('velm:file-saved', { id: data.id, saved: true });
    }
  });
  frame.src = '/velm/boards.html?embed=1' + (config.debug ? '&debug=1' : '');
</script>`;

// A test-only module, written only into this run's private copy of the bundle: the live wasm
// exports of a board tab, read through the same module instance `viewer.js` booted.
const PROBE = `import * as velm from './vellum_web.js';
window.__qaVelm = velm;
window.dispatchEvent(new Event('qa-probe-ready'));
`;

function makeRoot(name) {
  const root = path.join(temp, name);
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(args.dist, path.join(root, 'velm'), { recursive: true });
  fs.writeFileSync(path.join(root, 'velm', 'qa-probe.js'), PROBE);
  fs.writeFileSync(path.join(root, 'host.html'), HOST_PAGE);
  return root;
}

/** velmd as velm-host starts it: sidecar, port 0 (or the last one), a 64-hex token, a scratch HOME. */
let sidecarCount = 0;
async function startSidecar({ dataDir, origins, port = 0 }) {
  const token = randomBytes(32).toString('hex');
  const home = path.join(temp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const argv = ['serve', '--sidecar', '--data-dir', dataDir, '--port', String(port)];
  for (const origin of origins) argv.push('--app-origin', origin);
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8', VELMD_TOKEN: token };
  const child = spawn(args.velmd, argv, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  child.on('exit', () => children.delete(child));
  child.log = '';
  child.stderr.on('data', (c) => { child.log += c; });
  // A kept run keeps what velmd said, one file per process, for reading a failure afterwards.
  sidecarCount += 1;
  const logFile = path.join(temp, `velmd-${sidecarCount}-${path.basename(dataDir)}.log`);
  child.on('exit', (code, signal) => { if (args.keep) fs.writeFileSync(logFile, `${argv.join(' ')}\nexit ${code} ${signal || ''}\n${child.log}`); });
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
        try { value = JSON.parse(line); } catch { continue; }
        if (value.velmd === 'ready') { clearTimeout(timer); resolve(value); }
        else if (value.velmd === 'error') { clearTimeout(timer); reject(new Error(`velmd: ${value.code}: ${value.message}`)); }
      }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`velmd exited (${code})\n${child.log}`)); });
  });
  return { child, token, url: ready.url, base: `${ready.url}/`, port: ready.port };
}

async function stopVelmd(child) {
  if (!child || child.exitCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r));
  try { child.stdin.end(); } catch { /* closed */ }
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  await gone;
  clearTimeout(timer);
}

function apiClient(server) {
  return async function api(method, route, body, contentType = 'application/json') {
    const headers = { authorization: `Bearer ${server.token}` };
    if (body !== undefined) headers['content-type'] = contentType;
    const response = await fetch(new URL(route, server.base), {
      method, headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
}

/** A static server for the loopback variant: Tauri's development origin, `http://localhost:<port>`. */
function serveRoot(root) {
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml' };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://x.invalid');
    const file = path.resolve(root, decodeURIComponent(url.pathname.slice(1)) || 'host.html');
    if (!file.startsWith(root + path.sep)) { response.writeHead(403); response.end(); return; }
    fs.readFile(file, (error, body) => {
      if (error) { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(body);
    });
  });
  servers.add(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

/** A 64×48 PNG (a red square on blue), made without any library: stored blocks, CRC, Adler. */
function makePng(width = 64, height = 48) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const red = x > 16 && x < 48 && y > 12 && y < 36;
      const o = y * (width * 3 + 1) + 1 + x * 3;
      raw[o] = red ? 220 : 20; raw[o + 1] = red ? 40 : 90; raw[o + 2] = red ? 40 : 200;
    }
  }
  const blocks = [];
  for (let at = 0; at < raw.length; at += 65535) {
    const part = raw.subarray(at, Math.min(raw.length, at + 65535));
    const head = Buffer.alloc(5); head[0] = at + 65535 >= raw.length ? 1 : 0; head.writeUInt16LE(part.length, 1); head.writeUInt16LE(~part.length & 0xffff, 3);
    blocks.push(head, part);
  }
  let a = 1, b = 0; for (const byte of raw) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  const adler = Buffer.alloc(4); adler.writeUInt32BE(((b << 16) | a) >>> 0);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.concat([Buffer.from([0x78, 0x01]), ...blocks, adler])), chunk('IEND', Buffer.alloc(0))]);
}

/** Decodes an 8-bit RGB/RGBA PNG (a snapshot) into `{ width, height, at(x, y) -> [r, g, b] }`. */
function readPng(file) {
  const data = fs.readFileSync(file);
  let at = 8;
  let width = 0;
  let height = 0;
  let type = 0;
  const parts = [];
  while (at < data.length) {
    const length = data.readUInt32BE(at);
    const kind = data.toString('latin1', at + 4, at + 8);
    const body = data.subarray(at + 8, at + 8 + length);
    if (kind === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); type = body[9]; }
    else if (kind === 'IDAT') parts.push(body);
    at += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const bpp = type === 6 ? 4 : 3;
  const stride = width * bpp;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[(y - 1) * stride + x - bpp] : 0;
      let predicted = 0;
      if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      pixels[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return { width, height, at: (x, y) => { const o = Math.round(y) * stride + Math.round(x) * bpp; return [pixels[o], pixels[o + 1], pixels[o + 2]]; } };
}

/** WCAG relative luminance contrast of two sRGB triples. */
function contrastOf(first, second) {
  const lum = ([r, g, b]) => { const f = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const [hi, lo] = [lum(first), lum(second)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The helpers every page-side snippet can use (evaluated in the host page). */
const PRELUDE = `
const velmWindow = () => document.getElementById('velm').contentWindow;
const velmDoc = () => velmWindow().document;
const shell = () => velmWindow().velmShell;
const tabFrames = () => [...velmDoc().querySelectorAll('iframe.velm-tab-frame')];
const frontFrame = () => velmDoc().querySelector('iframe.velm-tab-frame:not([data-hidden])');
const frontWindow = () => { const f = frontFrame(); return f ? f.contentWindow : null; };
const frontDoc = () => frontWindow().document;
// A tab is usable once its tools are mounted: velm:ready comes before them (QA-6).
const frameOf = (id) => tabFrames().find((f) => { try { return new URL(f.src).searchParams.get('board') === id; } catch { return false; } }) || null;
const toolsIn = (f) => { try { return Boolean(f && f.contentWindow && f.contentWindow.document.querySelector('button[aria-label="Pen"]')); } catch { return false; } };
const usable = (t) => Boolean(t && t.state === 'ready' && toolsIn(frameOf(t.id)));
const byText = (root, selector, text) => [...root.querySelectorAll(selector)].find((n) => n.textContent.trim().includes(text)) || null;
const cellOf = (title) => [...velmDoc().querySelectorAll('.velm-lib-cell')].find((c) => { const card = c.querySelector('.velm-lib-card'); return card && card.textContent.includes(title); }) || null;
const paste = (text, w = frontWindow()) => {
  const data = new w.DataTransfer();
  data.setData('text/plain', text);
  const event = new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
  w.document.dispatchEvent(event);
  return event.defaultPrevented;
};
const absRect = (el) => {
  const r = el.getBoundingClientRect();
  let x = r.left, y = r.top, w = el.ownerDocument.defaultView;
  while (w && w.frameElement) { const f = w.frameElement.getBoundingClientRect(); x += f.left + w.frameElement.clientLeft; y += f.top + w.frameElement.clientTop; w = w.parent; }
  return { x, y, w: r.width, h: r.height, cx: x + r.width / 2, cy: y + r.height / 2 };
};
const probe = async (w = frontWindow()) => {
  if (w.__qaVelm) return w.__qaVelm;
  const ready = new Promise((r) => w.addEventListener('qa-probe-ready', r, { once: true }));
  const s = w.document.createElement('script'); s.type = 'module'; s.src = 'qa-probe.js'; w.document.head.append(s);
  await ready;
  return w.__qaVelm;
};
const editReport = async (w = frontWindow()) => { const v = await probe(w); const [editing, selection, dragging, marquee, items] = v.velm_edit_report().split(' ').map(Number); return { editing, selection, dragging, marquee, items }; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const toolButton = (label) => frontDoc().querySelector('button[aria-label="' + label + '"]');
const statusText = (w = frontWindow()) => { const n = w.document.getElementById('velm-status'); return n ? n.textContent : ''; };
const watchFetch = (w = frontWindow()) => {
  if (w.__qaFetchLog) return w.__qaFetchLog;
  const log = (w.__qaFetchLog = []);
  const original = w.fetch;
  w.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
    const body = init && init.body;
    const entry = { t: Math.round(w.performance.now()), method, path: new w.URL(url, w.location.href).pathname, bytes: body ? (body.byteLength ?? body.length ?? null) : 0 };
    log.push(entry);
    return original.apply(this, arguments).then((r) => { entry.status = r.status; entry.ms = Math.round(w.performance.now()) - entry.t; return r; }, (e) => { entry.error = String(e); throw e; });
  };
  return log;
};
const syncReport = async (w = frontWindow()) => {
  const v = await probe(w);
  const log = (w.__qaFetchLog || []).filter((e) => !/\\/blobs\\//.test(e.path)).slice(-12).map((e) => e.t + 'ms ' + e.method + ' ' + e.path.replace(/.*\\/boards\\//, 'boards/') + ' ' + (e.bytes ?? '?') + 'B -> ' + (e.status ?? e.error ?? 'pending') + (e.ms !== undefined ? ' in ' + e.ms + 'ms' : ''));
  return { push: typeof v.push_status === 'function' ? v.push_status() : 'n/a', state: typeof v.push_state === 'function' ? v.push_state() : 'n/a', items: (await editReport(w)).items, fetches: log };
};
`;

function pageRunner(wk) {
  return (body, timeout) => wk.eval(PRELUDE + '\n' + body, timeout);
}

/** Drag on the board in front with native mouse events, in top-level view points. */
async function drag(wk, from, to, steps = 12) {
  const events = [{ type: 'move', x: from.x, y: from.y }, { type: 'down', x: from.x, y: from.y }];
  for (let i = 1; i <= steps; i++) events.push({ type: 'drag', x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
  events.push({ type: 'up', x: to.x, y: to.y });
  await wk.mouse(events);
}
async function click(wk, at, clicks = 1) {
  const events = [{ type: 'move', x: at.x, y: at.y }];
  for (let c = 1; c <= clicks; c++) events.push({ type: 'down', x: at.x, y: at.y, clicks: c }, { type: 'up', x: at.x, y: at.y, clicks: c });
  await wk.mouse(events);
}

/**
 * Board menu > Export… > SVG > Export in the board in front, through the real dialog. Answers
 * what the web view did: a download asked for (and the policy applied), CSP violations, and
 * the sentence the board showed.
 */
async function exportSvg(wk, run) {
  const mark = wk.events.length;
  const opened = await run(`const t = frontDoc().querySelector('.velm-chrome-title'); if (!t) return 'no board name button'; t.click(); await wait(150);
    const row = [...frontDoc().querySelectorAll('.velm-chrome-menu-row')].find((n) => n.textContent.includes('Export'));
    if (!row) return 'rows: ' + [...frontDoc().querySelectorAll('.velm-chrome-menu-row')].map((n) => n.textContent).join('|'); row.click(); return true;`);
  check(opened === true, `Board menu: ${opened}`);
  await until('the export dialog', () => run(`return Boolean(frontDoc().querySelector('dialog.velm-io-dialog[open]'));`));
  await run(`const d = frontDoc().querySelector('dialog.velm-io-dialog[open]'); d.querySelector('input[type=radio][value=svg]').click(); await wait(100);
    [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click(); return true;`);
  await until('the export to finish', () => run(`return !frontDoc().querySelector('dialog.velm-io-dialog[open]') && /Export|saved/.test(statusText());`), { timeout: 20000 }).catch(() => null);
  await sleep(1200);
  const fresh = wk.events.slice(mark);
  return {
    asked: fresh.find((e) => e.event === 'download-requested') || null,
    saved: fresh.find((e) => e.event === 'download-saved') || null,
    started: fresh.find((e) => e.event === 'download-started') || null,
    csp: fresh.filter((e) => e.event === 'csp'),
    said: await run(`return statusText();`),
  };
}

// ── the runs ─────────────────────────────────────────────────────────────────

/**
 * The main run: `tauri://localhost`, everything the Velm tab must do in Open Bot Code on macOS.
 */
async function tauriRun(driver) {
  const R = 'tauri';
  const root = makeRoot('root-tauri');
  const picture = path.join(temp, 'picture.png');
  fs.writeFileSync(picture, makePng());
  const dataDir = path.join(temp, 'data-tauri');
  fs.mkdirSync(dataDir);
  const origin = 'tauri://localhost';
  let velmd = await startSidecar({ dataDir, origins: [origin] });
  let api = apiClient(velmd);
  const library = () => api('GET', '/api/v1/library');
  const boardNamed = async (title) => (await library()).boards.find((b) => b.title === title);
  const alpha = await api('POST', '/api/v1/boards', 'Alpha', 'text/plain');
  const beta = await api('POST', '/api/v1/boards', 'Beta', 'text/plain');

  const wk = await WK.start({ driver, root, openPanel: picture });
  const run = pageRunner(wk);
  const shots = path.join(temp, 'shots');
  fs.mkdirSync(shots, { recursive: true });
  const shot = async (name) => { try { await wk.snapshot(path.join(shots, `${name}.png`)); } catch { /* best effort */ } };
  const config = (server, extra = {}) => ({ token: server.token, apiBase: server.url, theme: 'light', colors: OBC_LIGHT, font: OBC_FONT, debug: true, ...extra });
  const hostUrl = (server, extra) => `${origin}/host.html#${encodeURIComponent(JSON.stringify(config(server, extra)))}`;
  let tabBooted = false;
  let penPath = [];

  try {
    await step(R, 'handshake: hello -> init -> velm:ready under tauri://localhost', async (note) => {
      const began = Date.now();
      await wk.load(hostUrl(velmd));
      await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready' && m.page === 'library');`), { timeout: 30000 });
      note(`ready ${Date.now() - began} ms after load`);
      const facts = await run(`
        const w = velmWindow();
        const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
        return { origin: w.location.origin, secure: w.isSecureContext, gpu: Boolean(adapter), log: hostLog.map((m) => m.type), errors: hostLog.filter((m) => m.type === 'velm:error') };`);
      note(`origin ${facts.origin}, secure ${facts.secure}, WebGPU adapter ${facts.gpu}; messages ${facts.log.join(' ')}`);
      check(facts.origin === 'tauri://localhost', `location.origin is ${facts.origin}`);
      check(facts.errors.length === 0, `errors: ${JSON.stringify(facts.errors)}`);
      check(facts.log[0] === 'velm:hello', 'the first message is not velm:hello');
    });

    await step(R, 'library: boards listed, host light theme and colours, no sign-in or server controls', async (note) => {
      await until('two cards', () => run(`return ['Alpha', 'Beta'].every((t) => cellOf(t));`));
      const look = await run(`
        const doc = velmDoc(); const css = getComputedStyle(doc.documentElement);
        const visible = (id) => { const n = doc.getElementById(id); return Boolean(n && !n.hidden && n.offsetParent); };
        return { theme: doc.documentElement.dataset.velmTheme, bg: css.getPropertyValue('--velm-bg').trim(), accent: css.getPropertyValue('--velm-accent').trim(),
          font: css.getPropertyValue('--velm-font-sans').trim(), change: visible('velm-change'), forget: visible('velm-forget'), connect: visible('velm-connect') };`);
      note(JSON.stringify(look));
      check(look.theme === 'light' && look.bg === OBC_LIGHT.canvas && look.accent === OBC_LIGHT.accent, `look ${JSON.stringify(look)}`);
      check(!look.change && !look.forget && !look.connect, 'server or sign-in controls are shown');
      await shot('library-light');
    });

    await step(R, 'theme: velm:set-theme dark applies live to the library', async () => {
      await run(`hostSend('velm:set-theme', { theme: 'dark', colors: ${JSON.stringify(OBC_DARK)}, font: ${JSON.stringify(OBC_FONT)} }); return true;`);
      await until('dark', () => run(`const css = getComputedStyle(velmDoc().documentElement); return velmDoc().documentElement.dataset.velmTheme === 'dark' && css.getPropertyValue('--velm-bg').trim() === '${OBC_DARK.canvas}';`));
      await shot('library-dark');
    });

    const menuOn = async (title, label) => {
      check(await run(`const cell = cellOf(${JSON.stringify(title)}); if (!cell) return false; cell.querySelector('.velm-lib-more').click(); return true;`), `no card for ${title}`);
      await until(`the menu for ${title}`, () => run(`return Boolean(velmDoc().querySelector('.velm-menu'));`));
      const picked = await run(`const menu = velmDoc().querySelector('.velm-menu'); const item = [...menu.querySelectorAll('.velm-menu-item')].find((n) => n.textContent.trim() === ${JSON.stringify(label)}); if (!item) return 'no item; have ' + [...menu.querySelectorAll('.velm-menu-item')].map((n) => n.textContent.trim()).join(' | '); item.click(); return 'ok';`);
      check(picked === 'ok', picked);
    };
    const submitDialog = async ({ value = null, choice = null } = {}) => {
      await until('a dialog', () => run(`return Boolean(velmDoc().querySelector('dialog.velm-dialog[open]'));`));
      const done = await run(`
        const dialog = velmDoc().querySelector('dialog.velm-dialog[open]');
        if (${JSON.stringify(choice)} !== null) { const row = [...dialog.querySelectorAll('.velm-dialog-choice')].find((n) => n.textContent.trim() === ${JSON.stringify(choice)}); if (!row) return 'no choice'; row.querySelector('input').click(); }
        if (${JSON.stringify(value)} !== null) { const field = dialog.querySelector('.velm-dialog-field'); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input', { bubbles: true })); }
        dialog.querySelector('button[type=submit]').click(); return 'ok';`);
      check(done === 'ok', done);
      await until('the dialog to close', () => run(`return !velmDoc().querySelector('dialog.velm-dialog[open]');`));
    };
    const scope = async (label) => check(await run(`const row = byText(velmDoc(), '.velm-lib-scope', ${JSON.stringify(label)}); if (!row) return false; row.click(); return true;`), `no scope ${label}`);

    await step(R, 'folders: a new folder through + and its dialog', async () => {
      check(await run(`const add = velmDoc().querySelector('.velm-lib-add'); if (!add) return false; add.click(); return true;`), 'no + button');
      await submitDialog({ value: 'Projects' });
      await until('the folder on the server', async () => (await library()).spaces.some((s) => s.name === 'Projects'));
    });

    await step(R, 'stars: star a board', async () => {
      await run(`cellOf('Alpha').querySelector('.velm-lib-star-btn').click(); return true;`);
      await until('Alpha starred', async () => (await boardNamed('Alpha')).starred === true);
    });

    await step(R, 'folders: move a board into a folder', async () => {
      await menuOn('Alpha', 'Move to folder…');
      await submitDialog({ choice: 'Projects' });
      await until('Alpha in Projects', async () => (await boardNamed('Alpha')).space === 'Projects');
    });

    await step(R, 'library: rename and duplicate a board', async () => {
      await menuOn('Beta', 'Rename…');
      await submitDialog({ value: 'Beta two' });
      await until('renamed', async () => Boolean(await boardNamed('Beta two')));
      await menuOn('Beta two', 'Duplicate');
      await until('the copy', () => boardNamed('Beta two copy'));
      await until('the copy listed', () => run(`return Boolean(cellOf('Beta two copy'));`));
    });

    await step(R, 'trash: delete, restore, delete, empty Recently deleted', async () => {
      const copy = await boardNamed('Beta two copy');
      await menuOn('Beta two copy', 'Delete');
      await until('trashed', async () => (await boardNamed('Beta two copy')).trashed !== null);
      await scope('Recently deleted');
      await until('in Recently deleted', () => run(`return Boolean(cellOf('Beta two copy'));`));
      await menuOn('Beta two copy', 'Restore');
      await until('restored', async () => (await boardNamed('Beta two copy')).trashed === null);
      await scope('All boards');
      await until('back', () => run(`return Boolean(cellOf('Beta two copy'));`));
      await menuOn('Beta two copy', 'Delete');
      await until('trashed again', async () => (await boardNamed('Beta two copy')).trashed !== null);
      await scope('Recently deleted');
      check(await until('the empty button', () => run(`const b = byText(velmDoc(), 'button', 'Empty Recently deleted'); if (!b) return false; b.click(); return true;`)), 'no empty button');
      await submitDialog({});
      await until('gone for good', async () => !(await library()).boards.some((b) => b.id === copy.id));
      await scope('All boards');
    });

    await step(R, 'tabs: a click opens the board in a tab; sync goes live; the bar says Live', async (note) => {
      const began = Date.now();
      await run(`cellOf('Alpha').querySelector('.velm-lib-card').click(); return true;`);
      const state = await until('the tab to settle', () => run(`const t = shell().tabs[0]; return t && (t.state === 'ready' || t.state === 'failed') ? t.state : false;`), { timeout: 60000 });
      note(`tab ${state} ${Date.now() - began} ms after the click`);
      check(state === 'ready', `the tab is ${state}: ${JSON.stringify(await run(`return hostLog.filter((m) => m.type === 'velm:error');`))}`);
      await until('the tools mounted', () => run(`return usable(shell().tabs[0]);`), { timeout: 20000 });
      tabBooted = true;
      const posted = await run(`return hostLog.filter((m) => m.type === 'velm:state').at(-1);`);
      check(posted && posted.page === 'board' && posted.board && posted.board.id === alpha.id, `last velm:state ${JSON.stringify(posted)}`);
      await until('sync live', () => run(`return frontWindow().velmReports.sync().startsWith('live');`), { timeout: 20000 });
      await until('the bar saying Live', () => run(`const n = frontDoc().querySelector('.velm-chrome-sync-word'); return n && n.textContent === 'Live';`), { timeout: 5000 });
      const theme = await run(`return frontWindow().velmReports.theme();`);
      note(`canvas: ${theme}`);
      check(theme.startsWith('dark') && theme.includes('#1a1a1a') && theme.includes('#007cf7'), `canvas theme ${theme}`);
    });

    const serverItems = async (id) => (await library()).boards.find((b) => b.id === id).items;
    const canvasRect = () => run(`return absRect(frontDoc().getElementById('canvas'));`);

    await step(R, 'edit: a pasted sticky, a shape and a pen stroke (native mouse) reach velmd', async (note) => {
      check(tabBooted, 'no board');
      check(await run(`return paste('qa sticky from wkwebview');`), 'the paste was not taken');
      await until('1 item on the server', async () => (await serverItems(alpha.id)) >= 1);
      const c = await canvasRect();
      await run(`toolButton('Shape').click(); await wait(150); return true;`);
      await drag(wk, { x: c.x + c.w * 0.25, y: c.y + c.h * 0.25 }, { x: c.x + c.w * 0.25 + 160, y: c.y + c.h * 0.25 + 100 });
      await until('2 items on the board', async () => (await run(`return (await editReport()).items;`)) >= 2, { timeout: 5000 });
      await run(`toolButton('Pen').click(); await wait(150); return true;`);
      const events = [{ type: 'move', x: c.x + c.w * 0.6, y: c.y + c.h * 0.6 }, { type: 'down', x: c.x + c.w * 0.6, y: c.y + c.h * 0.6 }];
      for (let i = 1; i <= 30; i++) events.push({ type: 'drag', x: c.x + c.w * 0.6 + i * 6, y: c.y + c.h * 0.6 + Math.sin(i / 4) * 40 });
      events.push({ type: 'up', x: c.x + c.w * 0.6 + 180, y: c.y + c.h * 0.6 });
      await wk.mouse(events, 8); // a hand's pace: 8 ms apart (back to back, WebKit coalesces the drags)
      await until('3 items on the board', async () => (await run(`return (await editReport()).items;`)) >= 3, { timeout: 5000 });
      await run(`const w = frontWindow(); w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); toolButton('Select').click(); return true;`);
      await until('3 items on the server', async () => (await serverItems(alpha.id)) >= 3, { timeout: 15000 });
      note(`board ${JSON.stringify(await run(`return await editReport();`))}, server ${await serverItems(alpha.id)}`);
      penPath = events.filter((e) => e.type === 'drag');
      await shot('board-edits-dark');
    });

    await step(R, 'dark mode: a pen stroke in the default ink reads on the dark canvas once it is drawn', async (note) => {
      // Click an empty spot first, so no selection outline sits on the stroke.
      const c = await canvasRect();
      await click(wk, { x: c.x + c.w * 0.92, y: c.y + c.h * 0.9 });
      await sleep(400);
      const file = path.join(shots, 'pen-dark.png');
      await wk.snapshot(file);
      const png = readPng(file);
      const ground = png.at(c.x + c.w * 0.92, c.y + c.h * 0.1);
      let best = 1;
      for (const point of penPath) for (let dy = -4; dy <= 4; dy++) best = Math.max(best, contrastOf(png.at(point.x, point.y + dy), ground));
      note(`canvas ${ground.join(',')}; the strongest stroke pixel has contrast ${best.toFixed(2)}:1 against it (the preview draws with theme_mode::on_canvas, at least 3:1)`);
      if (best < 1.5) throw new KnownBug('QA-3', `the committed stroke draws its explicit #1A1D1F unchanged on the #1a1a1a canvas (${best.toFixed(2)}:1): strokes.rs takes the colour without theme_mode::on_canvas, which only the preview applies`);
    });

    await step(R, 'undo / redo: the Undo and Redo buttons, then ⌘Z as a native key', async (note) => {
      const before = await run(`return (await editReport()).items;`);
      await run(`toolButton('Undo').click(); return true;`);
      await until('one item fewer on the board', async () => (await run(`return (await editReport()).items;`)) === before - 1, { timeout: 5000 });
      await until('one item fewer on the server', async () => (await serverItems(alpha.id)) === before - 1, { timeout: 15000 });
      await run(`toolButton('Redo').click(); return true;`);
      await until('back on the board', async () => (await run(`return (await editReport()).items;`)) === before, { timeout: 5000 });
      await until('back on the server', async () => (await serverItems(alpha.id)) === before, { timeout: 15000 });
      // A native ⌘Z, delivered to the WKWebView, after a native click on an empty part of the board.
      const c = await canvasRect();
      await click(wk, { x: c.x + c.w * 0.9, y: c.y + c.h * 0.15 });
      await wk.key('z', KEYS.z, ['cmd']);
      const after = await until('⌘Z to undo', async () => { const n = await run(`return (await editReport()).items;`); return n === before - 1 ? n : false; }, { timeout: 4000 }).catch(() => null);
      note(after === null ? '⌘Z (native NSEvent) did not undo — see the note in qa-velm.md' : '⌘Z (native) undid one item');
      if (after !== null) {
        await wk.key('z', KEYS.z, ['cmd', 'shift']);
        await until('⇧⌘Z to redo', async () => (await run(`return (await editReport()).items;`)) === before, { timeout: 4000 });
      }
      await until('the server agrees', async () => (await serverItems(alpha.id)) === before, { timeout: 15000 });
    });

    await step(R, 'text: double-click a sticky, type with native keys, commit; velmd can search the words', async (note) => {
      // The pasted sticky is where the paste aimed: find it by selecting all and reading the handles
      // is fragile, so put a fresh sticky in the middle and edit that one.
      const c = await canvasRect();
      await run(`toolButton('Sticky note').click(); await wait(100); return true;`);
      const at = { x: c.x + c.w * 0.45, y: c.y + c.h * 0.7 };
      await click(wk, at);
      await sleep(300);
      let open = await run(`const v = await probe(); return v.velm_caret_open ? v.velm_caret_open() : null;`);
      note(`after placing a sticky: caret open = ${open}`);
      if (!open) {
        await click(wk, at, 2);
        await sleep(300);
        open = await run(`const v = await probe(); return v.velm_caret_open();`);
        note(`after a native double-click: caret open = ${open}`);
      }
      check(open, 'no caret on the sticky');
      for (const ch of 'quokka') await wk.key(ch, KEYS[ch]);
      await sleep(300);
      const typed = await run(`const v = await probe(); return v.velm_caret_report ? v.velm_caret_report() : null;`);
      note(`caret report after typing: ${typed}`);
      await wk.key('\u001b', KEYS.escape);
      await sleep(300);
      await until('velmd finds the typed word', async () => {
        const found = await api('GET', '/api/v1/search?q=quokka');
        return found.results.some((r) => r.board === alpha.id);
      }, { timeout: 15000 });
    });

    await step(R, 'theme: the open board follows velm:set-theme light and dark, live (canvas pixels)', async (note) => {
      await run(`hostSend('velm:set-theme', { theme: 'light', colors: ${JSON.stringify(OBC_LIGHT)}, font: ${JSON.stringify(OBC_FONT)} }); return true;`);
      await until('the tab light', () => run(`return frontDoc().documentElement.dataset.velmTheme === 'light' && frontWindow().velmReports.theme().startsWith('light');`));
      note(`light canvas: ${await run(`return frontWindow().velmReports.theme();`)}`);
      const c = await canvasRect();
      const blank = { x: c.x + c.w * 0.92, y: c.y + c.h * 0.12 };
      const pixelAfter = async (name, ms) => { await sleep(ms); const file = path.join(shots, `${name}.png`); await wk.snapshot(file); return readPng(file).at(blank.x, blank.y); };
      const light = [await pixelAfter('board-light-0', 50), await pixelAfter('board-light-1', 500), await pixelAfter('board-light-2', 1500)];
      note(`a blank canvas pixel after light: ${light.map((p) => p.join(',')).join(' -> ')}`);
      const nudged = await run(`const w = frontWindow(); w.dispatchEvent(new w.PointerEvent('pointermove', { clientX: 400, clientY: 300, bubbles: true })); return true;`).then(() => pixelAfter('board-light-3', 300));
      note(`after a pointer move: ${nudged.join(',')}`);
      await run(`hostSend('velm:set-theme', { theme: 'dark', colors: ${JSON.stringify(OBC_DARK)}, font: ${JSON.stringify(OBC_FONT)} }); return true;`);
      await until('the tab dark', () => run(`return frontWindow().velmReports.theme().startsWith('dark');`));
      const dark = await pixelAfter('board-dark-again', 500);
      note(`and back to dark: ${dark.join(',')}`);
      check(light[2][0] > 200 && dark[0] < 60, `the canvas pixels did not follow: light ${light[2].join(',')}, dark ${dark.join(',')}`);
    });

    await step(R, 'tabs: velm:open-board and velm:new-board; at most 4 live frames; close; show-library', async (note) => {
      await run(`hostSend('velm:open-board', { id: ${JSON.stringify(beta.id)} }); return true;`);
      await until('Beta in front', () => run(`return shell().active === ${JSON.stringify(beta.id)};`));
      const made = [];
      for (const title of ['Gamma', 'Delta', 'Epsilon']) {
        await run(`hostSend('velm:new-board', { title: ${JSON.stringify(title)} }); return true;`);
        const board = await until(`${title} on the server`, () => boardNamed(title));
        made.push(board);
        await until(`${title} in front`, () => run(`return shell().active === ${JSON.stringify(board.id)};`));
        await until(`${title} ready`, () => run(`const t = shell().tabs.find((x) => x.id === ${JSON.stringify(board.id)}); return usable(t);`), { timeout: 60000 });
      }
      const live = await run(`return { tabs: shell().tabs.length, frames: tabFrames().length, live: shell().tabs.filter((t) => t.live).length };`);
      note(`5 boards open: ${JSON.stringify(live)}`);
      check(live.tabs === 5 && live.frames <= 4, `tabs ${JSON.stringify(live)}`);
      await run(`shell().activate(${JSON.stringify(alpha.id)}); return true;`);
      await until('Alpha back and ready', () => run(`const t = shell().tabs.find((x) => x.id === ${JSON.stringify(alpha.id)}); return shell().active === ${JSON.stringify(alpha.id)} && usable(t);`), { timeout: 60000 });
      const closeOne = await run(`const before = shell().tabs.length; velmDoc().querySelectorAll('.velm-tab-close')[shell().tabs.length - 1].click(); await wait(800); return [before, shell().tabs.length];`);
      note(`close: ${closeOne.join(' -> ')}`);
      check(closeOne[1] === closeOne[0] - 1, 'a tab did not close');
      await run(`hostSend('velm:show-library'); return true;`);
      await until('the library in front', () => run(`return shell().active === null;`));
    });

    await step(R, 'search: the library finds words inside boards and a hit opens (or reveals) its board', async () => {
      const type = (words) => run(`const f = velmDoc().getElementById('velm-search-field'); f.value = ${JSON.stringify(words)}; f.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
      await type('quokka');
      let asked = Date.now();
      await until('a hit inside Alpha', async () => {
        const n = await run(`return velmDoc().querySelectorAll('.velm-lib-inside .velm-search-hit').length;`);
        if (!n && Date.now() - asked > 2000) { asked = Date.now(); await type(''); await type('quokka'); }
        return n;
      }, { timeout: 20000 });
      await run(`velmDoc().querySelector('.velm-lib-inside .velm-search-hit').click(); return true;`);
      await until('Alpha in front', () => run(`return shell().active === ${JSON.stringify(alpha.id)};`));
      await run(`hostSend('velm:show-library'); return true;`);
      await type('');
      await run(`shell().activate(${JSON.stringify(alpha.id)}); return true;`);
      await until('Alpha ready', () => run(`return Boolean(frontWindow() && frontWindow().velmReports);`), { timeout: 30000 });
    });

    await step(R, 'images: a pasted PNG and the Image tool (native clicks; WKWebView open panel) reach velmd', async (note) => {
      const before = await run(`return (await editReport()).items;`);
      const bytes = [...fs.readFileSync(picture)];
      const taken = await run(`
        const w = frontWindow();
        const file = new w.File([new Uint8Array(${JSON.stringify(bytes)})], 'qa.png', { type: 'image/png' });
        const data = new w.DataTransfer(); data.items.add(file);
        const event = new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
        w.document.dispatchEvent(event); return event.defaultPrevented;`);
      check(taken, 'the picture paste was not taken');
      await until('a picture on the board', async () => (await run(`return (await editReport()).items;`)) === before + 1, { timeout: 10000 });
      const blobs = () => { const dir = path.join(dataDir, 'blobs'); let n = 0; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name)); else n++; } }; if (fs.existsSync(dir)) walk(dir); return n; };
      await until('the picture stored by velmd', async () => blobs() >= 1, { timeout: 15000 });
      note(`blob files on the server: ${blobs()}`);
      // The Image tool: More tools, then Image — both by native clicks, so the file input's click
      // carries a user gesture, as it does for a person.
      const more = await run(`return absRect(toolButton('More tools'));`);
      await click(wk, { x: more.cx, y: more.cy });
      const row = await until('the Image row', () => run(`const r = [...frontDoc().querySelectorAll('[role=menuitem], button')].find((n) => n.textContent.trim() === 'Image' && n.offsetParent); return r ? absRect(r) : false;`), { timeout: 5000 });
      await click(wk, { x: row.cx, y: row.cy });
      const panel = await wk.waitEvent((e) => e.event === 'open-panel', 5000).catch(() => null);
      note(panel ? `WKWebView asked for a file (open panel), answered with a PNG` : 'no open panel was asked for');
      check(panel, 'the Image tool did not open a file panel in WKWebView');
      await until('a second picture on the board', async () => (await run(`return (await editReport()).items;`)) === before + 2, { timeout: 10000 });
      await until('both on the server', async () => (await serverItems(alpha.id)) >= before + 2, { timeout: 15000 });
      await shot('board-pictures');
    });

    await step(R, 'export: Board menu > Export… > SVG from a host with no save call (no files:"host"): nothing is saved, and the board does not say it was (QA-2)', async (note) => {
      const outcome = await exportSvg(wk, run);
      note(`download requested: ${outcome.asked ? outcome.asked.policy : 'no'}; CSP: ${outcome.csp.map((e) => `${e.directive} ${e.blocked} in ${(e.href || '').replace(/\?.*/, '').replace(/.*\//, '')}`).join(', ') || 'none'}; the board says: "${outcome.said}"`);
      if (!outcome.asked && outcome.csp.some((e) => e.directive === 'frame-src') && /^Exported /.test(outcome.said)) {
        throw new KnownBug('QA-1', `WebKit checks the tab's <a download href=blob:> against boards.html's frame-src ('self', no blob:), blocks it, saves nothing — and the board says "${outcome.said}"`);
      }
      check(outcome.asked, 'no download was asked for');
      // wry 0.58.2 without `on_download` cancels it. That is why Open Bot Code sends
      // files:"host" (the `vd` run); here the board must only not claim a save it cannot see.
      if (String(outcome.asked.policy).startsWith('cancel')) {
        check(!outcome.saved, 'a cancelled download was saved');
        check(!/Exported /.test(outcome.said), `nothing was saved, yet the board says "${outcome.said}"`);
      } else {
        check(outcome.saved, 'the download was not saved');
      }
    });

    await step(R, 'history: list restore points, save a labelled version, restore an older one, undo the restore', async (note) => {
      const before = await api('GET', `/api/v1/boards/${alpha.id}/history`);
      note(`points before: ${before.points.length} (${before.points.map((p) => (p.label || 'auto') + ':' + p.items).join(', ')})`);
      check(before.points.length >= 1, 'no restore point at all');
      const openHistory = await run(`const t = frontDoc().querySelector('.velm-chrome-title'); t.click(); await wait(150); const row = [...frontDoc().querySelectorAll('.velm-chrome-menu-row')].find((n) => n.textContent.includes('History')); if (!row) return false; row.click(); return true;`);
      check(openHistory, 'no History… row');
      await until('the history list', () => run(`return frontDoc().querySelectorAll('.velm-history-point').length;`), { timeout: 10000 });
      // Save this version.
      await run(`const b = [...frontDoc().querySelectorAll('button')].find((n) => n.textContent.trim() === 'Save this version…'); b.click(); await wait(100);
        const f = frontDoc().querySelector('.velm-history-save .velm-io-field'); f.value = 'QA checkpoint'; f.dispatchEvent(new Event('input', { bubbles: true }));
        const go = [...frontDoc().querySelectorAll('.velm-history-save button')].find((n) => n.textContent.trim() === 'Save'); go.click(); return true;`);
      await until('the labelled point on the server', async () => (await api('GET', `/api/v1/boards/${alpha.id}/history`)).points.some((p) => p.label === 'QA checkpoint'), { timeout: 10000 });
      // Restore the oldest point (the board before its first change).
      const itemsNow = await run(`return (await editReport()).items;`);
      const restored = await run(`
        const rows = [...frontDoc().querySelectorAll('.velm-history-point')];
        rows.at(-1).click(); await wait(400);
        const r = [...frontDoc().querySelectorAll('button')].find((n) => n.textContent.trim() === 'Restore this version'); if (!r || r.disabled) return 'no restore button';
        r.click(); await wait(200);
        const yes = [...frontDoc().querySelectorAll('.velm-history-confirm button')].find((n) => n.textContent.trim() === 'Restore'); if (!yes) return 'no confirm';
        yes.click(); return 'ok';`);
      check(restored === 'ok', restored);
      const oldest = before.points.at(-1);
      await until('the board back at the old version', async () => (await run(`return (await editReport()).items;`)) === oldest.items, { timeout: 15000 });
      await until('the server too', async () => (await serverItems(alpha.id)) === oldest.items, { timeout: 15000 });
      const after = await api('GET', `/api/v1/boards/${alpha.id}/history`);
      note(`restored to ${oldest.items} items; points after: ${after.points.length} (${after.points.map((p) => (p.label || 'auto') + ':' + p.items).join(', ')})`);
      check(after.points.length >= before.points.length + 1, 'points were lost by the restore');
      check(after.points.some((p) => p.items === itemsNow), 'no point keeps the state before the restore');
      // A restore is an ordinary edit: undo brings the newer board back.
      await run(`const d = frontDoc().querySelector('dialog.velm-io-dialog[open]'); if (d) { const x = d.querySelector('.velm-io-close'); if (x) x.click(); } await wait(200); toolButton('Undo').click(); return true;`);
      await until('undo brings the board back', async () => (await run(`return (await editReport()).items;`)) === itemsNow, { timeout: 10000 });
      await until('and velmd has it', async () => (await serverItems(alpha.id)) === itemsNow, { timeout: 15000 });
    });

    await step(R, 'flush: velm:flush answers velm:flushed with nothing unsaved', async () => {
      await run(`hostSend('velm:flush', { id: 'qa-flush-1' }); return true;`);
      const answer = await until('flushed', () => run(`return hostLog.find((m) => m.type === 'velm:flushed' && m.id === 'qa-flush-1') || false;`), { timeout: 10000 });
      check(answer.unsaved === false, JSON.stringify(answer));
    });

    await step(R, 'visibility: velm:visibility false stops the board drawing, true resumes it', async (note) => {
      const count = `const w = frontWindow(); if (!w.__qaFrames) { w.__qaFrames = { n: 0 }; const proto = w.GPUCanvasContext.prototype; const original = proto.getCurrentTexture; proto.getCurrentTexture = function () { w.__qaFrames.n += 1; return original.call(this); }; }`;
      const rate = async () => run(`${count} const a = frontWindow().__qaFrames.n; await wait(1000); return frontWindow().__qaFrames.n - a;`);
      const shown = await rate();
      await run(`hostSend('velm:visibility', { visible: false }); return true;`);
      await sleep(300);
      const hidden = await rate();
      await run(`hostSend('velm:visibility', { visible: true }); return true;`);
      await sleep(300);
      const again = await rate();
      note(`frames per second: shown ${shown}, hidden ${hidden}, shown again ${again}`);
      check(shown > 30 && hidden === 0 && again > 30, `frames ${shown} / ${hidden} / ${again}`);
    });

    await step(R, 'reload: the host page reloads; tabs come back; the board and velmd keep every item', async (note) => {
      const tabsBefore = await run(`return shell().tabs.map((t) => t.id);`);
      const itemsBefore = await run(`return (await editReport()).items;`);
      await wk.reload();
      await until('ready again', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
      await until('the same tabs', () => run(`return JSON.stringify(shell().tabs.map((t) => t.id)) === ${JSON.stringify(JSON.stringify(tabsBefore))};`), { timeout: 10000 });
      await run(`shell().activate(${JSON.stringify(alpha.id)}); return true;`);
      await until('Alpha ready', () => run(`const t = shell().tabs.find((x) => x.id === ${JSON.stringify(alpha.id)}); return usable(t);`), { timeout: 60000 });
      await until('the same items', async () => (await run(`return (await editReport()).items;`)) === itemsBefore, { timeout: 15000 });
      note(`${tabsBefore.length} tabs and ${itemsBefore} items on Alpha after the reload`);
      const undoAfterReload = await run(`const v = await probe(); return v.velm_history_state ? v.velm_history_state() : null;`);
      note(`undo state after the reload: ${undoAfterReload}`);
    });

    await step(R, 'restart: velmd restarts on a new port and token; one velm:init; library and the open board follow', async () => {
      await stopVelmd(velmd.child);
      velmd = await startSidecar({ dataDir, origins: [origin] });
      api = apiClient(velmd);
      await api('POST', '/api/v1/boards', 'Zeta', 'text/plain');
      await run(`hostInit.apiBase = ${JSON.stringify(velmd.url)}; hostInit.token = ${JSON.stringify(velmd.token)}; hostSend('velm:init', hostInit); return true;`);
      const before = await serverItems(alpha.id);
      check(await run(`return paste('after the restart');`), 'the paste was not taken');
      await until('the edit on the new velmd', async () => (await serverItems(alpha.id)) === before + 1, { timeout: 20000 });
      await run(`hostSend('velm:show-library'); return true;`);
      await until('Zeta listed', () => run(`return Boolean(cellOf('Zeta'));`), { timeout: 15000 });
    });

    await step(R, 'token: in no address, no storage, no attribute', async () => {
      const found = await run(`
        const token = hostInit.token; const places = [];
        const look = (win, name) => {
          if (win.location.href.includes(token)) places.push(name + ' location');
          for (const store of ['sessionStorage', 'localStorage']) { const s = win[store]; for (let i = 0; i < s.length; i++) if ((s.getItem(s.key(i)) || '').includes(token)) places.push(name + ' ' + store); }
          for (const node of win.document.querySelectorAll('[src],[href]')) if ((node.getAttribute('src') || node.getAttribute('href') || '').includes(token)) places.push(name + ' ' + node.tagName);
        };
        look(velmWindow(), 'library'); tabFrames().forEach((f, i) => look(f.contentWindow, 'tab ' + i));
        return places;`);
      check(found.length === 0, `the token is in: ${found.join(', ')}`);
    });

    await step(R, 'pagehide: an edit made just before the iframe is removed (keepalive fetch with the token)', async (note) => {
      await run(`shell().activate(${JSON.stringify(alpha.id)}); return true;`);
      await until('Alpha ready', () => run(`return Boolean(frontWindow() && frontWindow().velmReports && frontWindow().velmReports.sync().startsWith('live'));`), { timeout: 30000 });
      const before = await serverItems(alpha.id);
      await run(`paste('made just before the frame went'); document.getElementById('velm').remove(); return true;`);
      const arrived = await until('the edit on velmd', async () => (await serverItems(alpha.id)) === before + 1, { timeout: 8000 }).then(() => true, () => false);
      note(arrived ? 'the pagehide keepalive push arrived' : 'the edit was lost when the iframe was removed');
      if (!arrived) throw new KnownBug('QA-2', 'an edit made in the frame just before the host removed the iframe never reached velmd (pagehide keepalive path)');
    });
  } finally {
    // The frame-src violation the export causes is QA-1's, reported by its own step.
    const qa1 = (e) => e.event === 'csp' && e.directive === 'frame-src' && String(e.blocked).startsWith('blob');
    const errors = wk.events.filter((e) => ['error', 'rejection', 'csp', 'process-terminated'].includes(e.event) && !qa1(e));
    const warnings = wk.events.filter((e) => e.event === 'console');
    await step(R, 'console: no uncaught error, CSP violation (besides QA-1\'s) or crashed web process in any frame', async (note) => {
      const counts = new Map();
      for (const e of warnings) { const key = `console.${e.level}: ${e.text.slice(0, 160)} (${(e.href || '').replace(/\?.*/, '').replace(/.*\//, '')})`; counts.set(key, (counts.get(key) || 0) + 1); }
      for (const [key, n] of counts) note(n > 1 ? `${key} ×${n}` : key);
      for (const e of wk.events.filter((x) => x.event === 'scheme-404' || x.event === 'resource-error')) note(`missing: ${e.url || e.src}`);
      check(errors.length === 0, errors.map((e) => `${e.event}: ${e.text || e.directive || ''} ${e.blocked || ''} (${(e.href || '').replace(/\?.*/, '')})`).join('\n'));
    });
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

/**
 * Export, layer by layer, in a copy of the bundle whose boards.html allows `frame-src blob:`
 * (the Velm-side fix for QA-1): first under wry 0.58.2's policy with no download handler (Open
 * Bot Code's Tauri shell today), then with a download handler (a shell with `on_download`).
 */
async function exportRun(driver) {
  const R = 'export';
  const root = makeRoot('root-export');
  const boardsHtml = path.join(root, 'velm', 'boards.html');
  const html = fs.readFileSync(boardsHtml, 'utf8');
  // The bundle may carry the fix already (boards.html 18:04 does); otherwise patch a private copy.
  const allowsBlob = /frame-src 'self' blob:/.test(html);
  if (!allowsBlob) {
    check(html.includes("frame-src 'self';"), 'boards.html has no frame-src to patch');
    fs.writeFileSync(boardsHtml, html.replace("frame-src 'self';", "frame-src 'self' blob:;"));
  }
  const origin = 'tauri://localhost';
  const dataDir = path.join(temp, 'data-export');
  fs.mkdirSync(dataDir);
  const velmd = await startSidecar({ dataDir, origins: [origin] });
  const api = apiClient(velmd);
  const board = await api('POST', '/api/v1/boards', 'Exported board', 'text/plain');
  const downloads = path.join(temp, 'downloads');
  for (const variant of ['no download handler (Open Bot Code today)', 'with a download handler (Tauri on_download)']) {
    const handler = variant.startsWith('with');
    const wk = await WK.start({ driver, root, downloads: handler ? `save:${downloads}` : null });
    const run = pageRunner(wk);
    try {
      await step(R, `export with frame-src blob: allowed, ${variant}`, async (note) => {
        const config = { token: velmd.token, apiBase: velmd.url, theme: 'dark', colors: OBC_DARK, font: OBC_FONT, debug: true };
        await wk.load(`${origin}/host.html#${encodeURIComponent(JSON.stringify(config))}`);
        await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
        await run(`hostSend('velm:open-board', { id: ${JSON.stringify(board.id)} }); return true;`);
        await until('the tab ready', () => run(`const t = shell().tabs[0]; return usable(t);`), { timeout: 60000 });
        await run(`paste('something to export'); return true;`);
        await sleep(500);
        const outcome = await exportSvg(wk, run);
        note(`download requested: ${outcome.asked ? outcome.asked.policy : 'no'}; saved: ${outcome.started ? outcome.started.path : 'no'}; CSP: ${outcome.csp.length}; the board says: "${outcome.said}"`);
        check(outcome.csp.length === 0, `CSP violations: ${outcome.csp.map((e) => e.directive).join(', ')}`);
        check(outcome.asked, 'no download was asked for');
        if (!handler) {
          if (/^Exported /.test(outcome.said)) throw new KnownBug('QA-2', `wry cancels the download (no on_download handler in crates/tauri-shell) and nothing is saved, yet the board says "${outcome.said}"`);
          return;
        }
        await until('the file on disk', () => fs.existsSync(downloads) && fs.readdirSync(downloads).length > 0, { timeout: 10000 });
        const file = path.join(downloads, fs.readdirSync(downloads)[0]);
        const head = fs.readFileSync(file, 'utf8').slice(0, 200);
        note(`${path.basename(file)}: ${fs.statSync(file).size} bytes`);
        check(/<svg|<\?xml/.test(head), `not an SVG: ${head.slice(0, 60)}`);
      });
    } finally {
      await wk.quit();
    }
  }
  await stopVelmd(velmd.child);
}

/**
 * Open Bot Code's own host half (VD's velm-frame.ts / velm-embed-protocol.ts / velm-theme.ts),
 * bundled from the OBC clone, with OBC's brand tokens: the page reads its theme the way the app does.
 * Writes `/obc/host.js`, `/obc/tokens*.css` and `/host-vd.html` into `root`.
 */
function addObcHost(root) {
  const source = fs.readFileSync(path.join(HERE, 'qa_obc_host.ts'), 'utf8');
  const entry = path.join(temp, 'qa_obc_host.entry.ts');
  fs.writeFileSync(entry, source.replaceAll('"OBC/', `"${args.obc}/`));
  const out = path.join(root, 'obc');
  fs.mkdirSync(out, { recursive: true });
  execFileSync(path.join(args.obc, 'node_modules', '.bin', 'esbuild'), [entry, '--bundle', '--format=esm', '--platform=browser', '--target=safari16', `--outfile=${path.join(out, 'host.js')}`, '--log-level=warning'], { cwd: args.obc, stdio: 'inherit' });
  for (const name of ['tokens.css', 'tokens-light.css']) fs.copyFileSync(path.join(args.obc, 'packages', 'brand', 'src', name), path.join(out, name));
  fs.writeFileSync(path.join(root, 'host-vd.html'), `<!doctype html>
<html data-codebot-color-scheme="dark">
<meta charset="utf-8">
<title>QA host: Open Bot Code's Velm tab code</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/obc/tokens.css">
<link rel="stylesheet" href="/obc/tokens-light.css">
<style>html,body{margin:0;height:100%;overflow:hidden;background:var(--codebot-bg-canvas)}iframe{border:0;display:block;width:100%;height:100%}</style>
<body>
<script type="module" src="/obc/host.js"></script>
</body>
</html>`);
}

async function vdRun(driver) {
  const R = 'vd';
  const root = makeRoot('root-vd');
  addObcHost(root);
  const origin = 'tauri://localhost';
  const dataDir = path.join(temp, 'data-vd');
  fs.mkdirSync(dataDir);
  let velmd = await startSidecar({ dataDir, origins: [origin] });
  let api = apiClient(velmd);
  const board = await api('POST', '/api/v1/boards', 'From the rail', 'text/plain');
  const items = async () => (await api('GET', '/api/v1/library')).boards.find((b) => b.id === board.id).items;
  const wk = await WK.start({ driver, root });
  const run = pageRunner(wk);
  const libraryLook = `const css = getComputedStyle(velmDoc().documentElement); return { theme: velmDoc().documentElement.dataset.velmTheme, bg: css.getPropertyValue('--velm-bg').trim(), raised: css.getPropertyValue('--velm-surface-raised').trim(), accent: css.getPropertyValue('--velm-accent').trim() };`;
  try {
    await step(R, 'VD host code: hello -> init with the theme read from OBC tokens (raised included) -> ready', async (note) => {
      await wk.load(`${origin}/host-vd.html#${encodeURIComponent(JSON.stringify({ token: velmd.token, apiBase: velmd.url, scheme: 'dark', debug: true }))}`);
      await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
      const sent = await run(`return sentLog[0];`);
      note(`init theme: ${JSON.stringify(sent.theme)}`);
      check(sent.theme.mode === 'dark' && sent.theme.colors.canvas === '#1a1a1a' && sent.theme.colors.raised === '#242424', 'VD read other tokens than packages/brand/src/tokens.css holds');
      const look = await run(libraryLook);
      note(`library: ${JSON.stringify(look)}`);
      check(look.theme === 'dark' && look.bg === '#1a1a1a' && look.raised === '#242424', JSON.stringify(look));
    });
    await step(R, 'VD host code: OBC switches to light -> watchVelmTheme -> velm:set-theme, live', async (note) => {
      await run(`hostSetScheme('light'); return true;`);
      await until('the library light', async () => { const l = await run(libraryLook); return l.theme === 'light' && l.bg === '#f5f5f6' && l.raised === '#fcfcfc'; });
      note(`sent: ${JSON.stringify(await run(`return sentLog.at(-1);`))}`);
    });
    await step(R, 'VD host code: openBoard -> a tab, ready; an edit reaches velmd; the canvas follows OBC dark', async (note) => {
      await run(`hostBridge.openBoard(${JSON.stringify(board.id)}); return true;`);
      await until('the tab ready', () => run(`const t = shell().tabs[0]; return usable(t);`), { timeout: 60000 });
      check(await run(`watchFetch(); return paste('placed through the OBC host');`), 'paste not taken');
      try {
        await until('the edit on velmd', async () => (await items()) === 1, { timeout: 15000 });
      } catch (error) {
        const report = await run(`return await syncReport();`).catch((e) => String(e));
        throw new Error(`${error.message}; velmd has ${await items()} items; the tab: ${JSON.stringify(report)}; velmd said: ${velmd.child.log.slice(-1500) || '(nothing)'}`);
      }
      await run(`hostSetScheme('dark'); return true;`);
      await until('the canvas dark', () => run(`return frontWindow().velmReports.theme().startsWith('dark canvas #1a1a1a');`));
      note(await run(`return frontWindow().velmReports.theme();`));
    });
    await step(R, 'VD host code: flush() right after an edit resolves "nothing unsaved" and velmd has the edit', async () => {
      const before = await items();
      const unsaved = await run(`watchFetch(); paste('flushed at once'); return await hostBridge.flush();`);
      const after = await items();
      const report = after === before + 1 && unsaved === false ? null : await run(`return await syncReport();`).catch((e) => String(e));
      check(unsaved === false, `flush answered unsaved=${unsaved}; the tab: ${JSON.stringify(report)}`);
      check(after === before + 1, `velmd does not have the edit when flush answered (${before} -> ${after}); the tab: ${JSON.stringify(report)}; velmd said: ${velmd.child.log.slice(-1500) || '(nothing)'}`);
    });
    await step(R, 'VD host code: setVisible(false) stops drawing, setVisible(true) resumes', async (note) => {
      const count = `const w = frontWindow(); if (!w.__qaFrames) { w.__qaFrames = { n: 0 }; const proto = w.GPUCanvasContext.prototype; const original = proto.getCurrentTexture; proto.getCurrentTexture = function () { w.__qaFrames.n += 1; return original.call(this); }; }`;
      const rate = () => run(`${count} const a = frontWindow().__qaFrames.n; await wait(1000); return frontWindow().__qaFrames.n - a;`);
      await run(`hostBridge.setVisible(false); return true;`);
      await sleep(300);
      const hidden = await rate();
      await run(`hostBridge.setVisible(true); return true;`);
      await sleep(300);
      const shown = await rate();
      note(`frames per second hidden ${hidden}, shown ${shown}`);
      check(hidden === 0 && shown > 30, `${hidden} / ${shown}`);
    });
    await step(R, 'VD host code: Export… > SVG goes to the host (files:"host" -> velm:save-file), and only then says Exported (QA-2)', async (note) => {
      const outcome = await exportSvg(wk, run);
      const saved = await run(`return savedFiles.map((f) => ({ name: f.name, mime: f.mime, size: f.size, svg: f.text.includes('<svg') }));`);
      const asked = await run(`return hostLog.filter((m) => m.type === 'velm:save-file').length;`);
      note(`velm:save-file ${asked}; the host saved ${JSON.stringify(saved)}; WebKit download requested: ${outcome.asked ? outcome.asked.policy : 'no'}; the board says "${outcome.said}"`);
      check(!outcome.asked, 'WebKit was asked for a download although the host saves files (wry would cancel it)');
      check(asked === 1, `${asked} velm:save-file messages`);
      check(saved.length === 1 && saved[0].mime === 'image/svg+xml' && saved[0].svg && saved[0].size > 100, `saved ${JSON.stringify(saved)}`);
      check(/^Exported .*\.svg\./.test(outcome.said), `the board says "${outcome.said}"`);
    });
    await step(R, 'VD host code: velmd restarts (new port and token) -> init again -> edits reach the new velmd', async () => {
      await stopVelmd(velmd.child);
      velmd = await startSidecar({ dataDir, origins: [origin] });
      api = apiClient(velmd);
      const before = await items();
      await run(`hostSetConnection({ token: ${JSON.stringify(velmd.token)}, apiBase: ${JSON.stringify(velmd.url)} }); return true;`);
      check(await run(`return paste('after the restart, OBC host');`), 'paste not taken');
      await until('the edit on the new velmd', async () => (await items()) === before + 1, { timeout: 20000 });
    });
  } finally {
    const qa1 = (e) => e.event === 'csp' && e.directive === 'frame-src' && String(e.blocked).startsWith('blob');
    const errors = wk.events.filter((e) => ['error', 'rejection', 'csp', 'process-terminated'].includes(e.event) && !qa1(e));
    await step(R, 'console: no uncaught error or CSP violation (besides QA-1\'s)', async () => {
      check(errors.length === 0, errors.map((e) => `${e.event}: ${e.text || e.directive || ''} ${e.blocked || ''}`).join('\n'));
    });
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

/**
 * QA-6: a board tab says `velm:ready` before it can take an edit. viewer.js posts `velm:ready`
 * and only then imports pictures.js (the paste listener) and tools.js (which switches editing
 * on), so a paste in between is lost: first with no listener at all, then — while tools.js is
 * still loading — taken by pictures.js and dropped by the wasm ("this board is not editable"),
 * with nothing on screen to say so. Seen first as a flaky `vd` step; pinned here by pasting a set
 * time after the shell receives the tab's ready, and by answering tools.js late (`slow`).
 */
async function readyRun(driver) {
  const R = 'ready';
  const root = makeRoot('root-ready');
  addObcHost(root);
  const origin = 'tauri://localhost';
  const dataDir = path.join(temp, 'data-ready');
  fs.mkdirSync(dataDir);
  const velmd = await startSidecar({ dataDir, origins: [origin] });
  const api = apiClient(velmd);
  const wk = await WK.start({ driver, root });
  const run = pageRunner(wk);
  try {
    await wk.load(`${origin}/host-vd.html#${encodeURIComponent(JSON.stringify({ token: velmd.token, apiBase: velmd.url, scheme: 'dark' }))}`);
    await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
    await step(R, 'a paste in the first moments after a board tab says velm:ready is made (and reaches velmd)', async (note) => {
      // The tab posts velm:ready (viewer.js) and only then imports pictures.js (the paste
      // listener), tools.js (which switches editing on) and the rest. This pastes into the tab a
      // set time after the shell receives that ready, on a new board each time.
      const rows = [];
      const plan = [[-1, 0], [0, 0], [10, 0], [20, 0], [40, 0], [80, 0], [160, 0], [320, 0], [100, 400], [600, 400]];
      for (const [delay, slowTools] of plan) {
        // With tools.js answered late, as on a slower machine or a cold cache: pictures.js (the
        // paste listener) is mounted, tools.js (editing on) is not yet.
        await wk.slow('/velm/tools.js', slowTools);
        const board = await api('POST', '/api/v1/boards', `Ready ${delay} ${slowTools}`, 'text/plain');
        const id = JSON.stringify(board.id);
        const count = async () => (await api('GET', '/api/v1/library')).boards.find((b) => b.id === board.id).items;
        const at = await run(`const sw = velmWindow();
          return await new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ error: 'no velm:ready from the tab in 30 s' }), 30000);
            const onMessage = (event) => {
              const data = event.data;
              if (!data || data.type !== 'velm:ready' || data.page !== 'board') return;
              if (![...sw.document.querySelectorAll('iframe.velm-tab-frame')].some((f) => f.contentWindow === event.source)) return;
              sw.removeEventListener('message', onMessage, true);
              const w = event.source;
              const act = () => {
                clearTimeout(timer);
                const palette = Boolean(w.document.querySelector('button[aria-label="Pen"]'));
                resolve({ taken: paste('pasted ${delay} ms after ready', w), palette });
              };
              if (${delay} < 0) act(); else setTimeout(act, ${delay});
            };
            sw.addEventListener('message', onMessage, true);
            hostBridge.openBoard(${id});
          });`);
        const landed = await until('on velmd', async () => (await count()) === 1, { timeout: 4000, every: 50 }).then(() => true, () => false);
        const local = await run(`return (await editReport()).items;`).catch(() => '?');
        rows.push({ delay, slowTools, ...at, local, landed });
        note(`${delay < 0 ? 'same task as ready' : `${delay} ms after ready`}${slowTools ? ` (tools.js ${slowTools} ms late)` : ''}: tools mounted ${at.palette}, paste taken ${at.taken}, items in the tab ${local}, on velmd ${landed}`);
        await run(`await shell().closeTab(${id}, { flush: false }); return true;`).catch(() => null);
      }
      await wk.slow('/velm/tools.js', 0);
      const dropped = rows.filter((r) => !r.landed);
      const said = dropped.map((r) => (r.delay < 0 ? 'same task' : `${r.delay} ms`) + (r.slowTools ? ` with tools.js ${r.slowTools} ms late` : '') + (r.taken ? ' (taken, nothing made)' : ' (no handler yet)')).join(', ');
      if (dropped.length) throw new KnownBug('QA-6', `${dropped.length} of ${rows.length} pastes made after the tab's velm:ready were dropped: ${said}`);
    });
  } finally {
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

// ── Miro's clipboard, as docs/02-miro-formats.md §2 records it from a real copy ──────────────
//
// `text/html` with Chrome's `<meta charset='utf-8'>` in front (what a Chromium browser or Miro's
// Electron app puts on the macOS pasteboard), one empty `<span data-meta>`, the marker escaped
// inside the attribute, an UNPADDED base64 of the JSON with 197 subtracted from every byte, and
// the full envelope (isProtected, boardId as 8 bytes, version 2, host, copierType, asPortalAmount).
// Objects keep id == index; `type` 14 is a widget, 10 a group; most positions are parent-relative.

function miroClipboard(objects, { boardId = '-3074457345618258602', padded = false } = {}) {
  const id = Buffer.alloc(8);
  id.writeBigInt64BE(BigInt(boardId));
  const json = JSON.stringify({ isProtected: false, boardId: id.toString('base64'), version: 2, host: 'miro.com', copierType: 'COPY', asPortalAmount: 0, data: { objects } });
  let b64 = Buffer.from(Buffer.from(json, 'utf8').map((byte) => (byte - 197) & 0xff)).toString('base64');
  if (!padded) b64 = b64.replace(/=+$/, '');
  return { html: `<meta charset='utf-8'><span data-meta="&lt;--(miro-data-v1)${b64}(/miro-data-v1)--&gt;"></span>`, json };
}

/** Reads a clipboard HTML back the way vellum-import does (for comparing what WebKit handed over). */
function miroDecode(html) {
  const meta = /data-meta="([^"]*)"/.exec(html);
  if (!meta) return null;
  const value = meta[1].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  const body = /<--\(miro-data-v1\)([^(]*)\(\/miro-data-v1\)/.exec(value);
  if (!body) return null;
  return Buffer.from(Buffer.from(body[1].trim(), 'base64').map((byte) => (byte + 197) & 0xff)).toString('utf8');
}

const miroWidget = (index, type, json) => ({ id: index, initialId: String(3458764590000000000n + BigInt(index)), type: 14, meta: { isLocked: false }, widgetData: { type, json } });
const at = (x, y, parent = null) => ({
  _position: { offsetPx: { x, y }, schema: parent === null ? 'canvasOffsetPx' : 'parentOffsetPx' },
  _parent: parent === null ? null : { index: parent },
  scale: { scale: 1 }, relativeScale: { scale: 1 }, rotation: { rotation: 0 }, relativeRotation: { rotation: 0 },
});

/** A retro board with one of each widget type §2.1 lists, a group, a binding connector and an unknown type. */
function miroRetroBoard() {
  return [
    miroWidget(0, 'frame', { ...at(0, 0), x: 0, y: 0, width: 1600, height: 900, text: 'Sprint 42 retro', prevFrameIndex: null, speakerNotes: '', style: '{"bc":16777215,"bo":1}' }),
    miroWidget(1, 'sticker', { ...at(200, 200, 0), size: { width: 199, height: 228 }, text: '<p>Deploys are <strong>faster</strong></p><p><br /></p>', style: '{"sbc":16775070,"fs":0,"fsa":1,"ffn":"Noto Sans","ta":"c","tav":"m"}', 'ns:author': 'qa' }),
    miroWidget(2, 'sticker', { ...at(450, 200, 0), size: { width: 199, height: 228 }, text: '<p>Flaky tests 😬 — Größe “quotes” &amp; ampersands</p>', style: '{"sbc":12188415,"fs":0,"fsa":1}' }),
    miroWidget(3, 'sticker', { ...at(700, 200, 0), size: { width: 199, height: 228 }, text: '<p>طلبات الدمج أسرع</p>', style: '{"sbc":16760576}' }),
    miroWidget(4, 'text', { ...at(1200, -600), size: { width: 400, height: 60 }, text: '<p><a href="https://example.com/runbook">https://example.com/runbook</a></p>', style: '{"fs":24,"ffn":"Noto Sans","ta":"l","tc":1710618,"b":1}' }),
    miroWidget(5, 'paint', { ...at(-900, 300), size: { width: 80, height: 40 }, points: [{ x: 0, y: 0 }, { x: 20, y: 15 }, { x: 45, y: 10 }, { x: 80, y: 40 }], style: '{"lc":16711680,"t":4,"lo":1}' }),
    miroWidget(6, 'line', { primary: { point: { x: 1, y: 0.5 }, positionType: 0, widgetIndex: 1 }, secondary: { point: { x: 0, y: 0.5 }, positionType: 0, widgetIndex: 2 }, points: [], _position: null, style: '{"lc":3355443,"ls":2,"t":2,"lt":1,"a_start":0,"a_end":9,"jump":0}', line: { captions: [] } }),
    miroWidget(7, 'preview', { ...at(1200, 0), size: { width: 250, height: 289 }, visualType: 0, openGraph: { title: 'Example Domain', description: 'For use in documents', url: 'https://example.org/' }, path: { path: 'https://example.org/' } }),
    miroWidget(8, 'embed', { ...at(1200, 400), size: { width: 320, height: 180 }, custom_data: { title: 'Demo video', url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', description: '', html: '<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>', provider_name: 'YouTube' }, provider: { name: 'YouTube' } }),
    miroWidget(9, 'image', { ...at(-900, -300), size: { width: 640, height: 480 }, crop: { x: 0, y: 0, width: 640, height: 480, shape: 'custom' }, resource: { id: '3458764500000000123', name: 'diagram.png', width: 640, height: 480 } }),
    { id: 10, initialId: '3458764590000000010', type: 10, meta: {}, items: [1, 2] },
    miroWidget(11, 'shape', { ...at(-400, 600), size: { width: 200, height: 120 }, shape: 'round_rectangle', text: '<p>A shape</p>', style: '{"bc":16777215,"brc":1710618}' }),
    miroWidget(12, 'structured_document', { ...at(-400, -700), size: { width: 400, height: 300 }, content: [{ insert: 'Action items\n', attributes: { header: 1 } }, { insert: 'Fix the flaky tests', attributes: {} }, { insert: '\n', attributes: { list: 'bullet' } }] }),
  ];
}

/** A full-board copy of about the reference size (§2: 596 objects, ~1 MB): stickies and ink on a wide grid. */
function miroBigBoard(count = 596) {
  const objects = [miroWidget(0, 'frame', { ...at(0, 0), x: 0, y: 0, width: 12000, height: 7000, text: 'Big board', prevFrameIndex: null, speakerNotes: '', style: '{"bc":16777215,"bo":1}' })];
  for (let i = 1; i < count; i++) {
    const column = i % 30;
    const row = Math.floor(i / 30);
    if (i % 3 === 0) {
      const points = Array.from({ length: 160 }, (_, k) => ({ x: Math.round(k * 1.7 * 100) / 100, y: Math.round(Math.sin(k / 9) * 60 * 100) / 100 }));
      objects.push(miroWidget(i, 'paint', { ...at(column * 400 + 120, row * 340 + 150, 0), size: { width: 272, height: 120 }, points, style: '{"lc":2201331,"t":3,"lo":1}' }));
    } else {
      objects.push(miroWidget(i, 'sticker', { ...at(column * 400 + 120, row * 340 + 150, 0), size: { width: 199, height: 228 }, text: `<p>Note ${i}: ${'a few words to read on the note '.repeat(3)}</p>`, style: '{"sbc":16775070,"fs":0,"fsa":1}' }));
    }
  }
  return objects;
}

/**
 * VG's pieces in WKWebView: every export format through `files: "host"` (the path Open Bot Code
 * needs, QA-2), a PNG near the caps (time and the WebContent process's memory), History restore
 * (the tauri run), and Miro: a realistic clipboard pasted, a reference-size one, and what WebKit
 * itself hands a page for Miro's HTML from another app (a native drop from a private pasteboard:
 * the same pasteboard reader a ⌘V uses, without touching the user's clipboard).
 */
async function ioRun(driver) {
  const R = 'io';
  const root = makeRoot('root-io');
  const origin = 'tauri://localhost';
  const dataDir = path.join(temp, 'data-io');
  fs.mkdirSync(dataDir);
  const velmd = await startSidecar({ dataDir, origins: [origin] });
  const api = apiClient(velmd);
  const board = await api('POST', '/api/v1/boards', 'Retro', 'text/plain');
  const big = await api('POST', '/api/v1/boards', 'Big', 'text/plain');
  const serverItems = async (id) => (await api('GET', '/api/v1/library')).boards.find((b) => b.id === id).items;
  const wk = await WK.start({ driver, root });
  const run = pageRunner(wk);
  const count = () => run(`return (await editReport()).items;`);
  const pastePayload = (html, text) => run(`
    const w = frontWindow();
    const data = new w.DataTransfer();
    data.setData('text/html', ${JSON.stringify(html)});
    data.setData('text/plain', ${JSON.stringify(text)});
    const event = new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    w.document.dispatchEvent(event);
    return event.defaultPrevented;`, 60000);
  const openBoard = async (id) => {
    await run(`hostSend('velm:open-board', { id: ${JSON.stringify(id)} }); return true;`);
    await until('the tab ready', () => run(`const t = shell().tabs.find((x) => x.id === ${JSON.stringify(id)}); return shell().active === ${JSON.stringify(id)} && usable(t);`), { timeout: 60000 });
    await until('sync live', () => run(`return frontWindow().velmReports.sync().startsWith('live');`), { timeout: 20000 });
  };
  const rss = async (pid) => { try { return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) * 1024; } catch { return 0; } };
  const mb = (bytes) => `${Math.round(bytes / 1048576)} MB`;
  try {
    await wk.load(`${origin}/host.html#${encodeURIComponent(JSON.stringify({ token: velmd.token, apiBase: velmd.url, theme: 'dark', colors: OBC_DARK, font: OBC_FONT, debug: true, files: 'host' }))}`);
    await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
    await openBoard(board.id);

    await step(R, 'Miro: a realistic clipboard (every widget type of §2.1, group, connector, unpadded) pasted into the open board', async (note) => {
      const { html, json } = miroClipboard(miroRetroBoard());
      note(`payload: ${html.length} characters of HTML, ${json.length} of JSON, ${miroRetroBoard().length} objects`);
      check(miroDecode(html) === json, 'the test payload does not decode back (test bug)');
      const before = await count();
      const began = Date.now();
      check(await pastePayload(html, 'Deploys are faster'), 'the paste was not taken');
      const landed = await until('the Miro items on the board', async () => { const n = await count(); return n > before ? n : false; }, { timeout: 30000 });
      await sleep(500);
      const after = await count();
      const said = await run(`return [...frontDoc().querySelectorAll('[role=status], .velm-toast, #velm-status')].map((n) => n.textContent.trim()).filter(Boolean).join(' | ');`);
      const selection = await run(`return (await editReport()).selection;`);
      note(`${after - before} items landed in ${Date.now() - began} ms (first seen with ${landed - before}); selected ${selection}; the page says: ${said}`);
      check(after - before >= 9, `only ${after - before} items from 12 widgets`);
      check(selection === after - before, `the pasted items are not the selection (${selection} of ${after - before})`);
      await until('velmd has them', async () => (await serverItems(board.id)) === after, { timeout: 15000 });
      await run(`toolButton('Undo').click(); return true;`);
      await until('one undo takes the whole paste', async () => (await count()) === before, { timeout: 5000 });
      await run(`toolButton('Redo').click(); return true;`);
      await until('redo brings it back', async () => (await count()) === after, { timeout: 5000 });
      await until('velmd agrees', async () => (await serverItems(board.id)) === after, { timeout: 15000 });
      await wk.snapshot(path.join(temp, 'miro-retro.png')).catch(() => null);
    });

    await step(R, 'Miro: what WebKit hands a page for Miro\'s HTML from another app (native drop, private pasteboard)', async (note) => {
      const { html, json } = miroClipboard(miroRetroBoard());
      await run(`
        const w = frontWindow(); w.__qaDrop = null;
        w.document.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }, true);
        w.document.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); w.__qaDrop = { types: [...e.dataTransfer.types], html: e.dataTransfer.getData('text/html'), text: e.dataTransfer.getData('text/plain') }; }, true);
        return true;`);
      const c = await run(`return absRect(frontDoc().getElementById('canvas'));`);
      const at2 = { x: c.cx, y: c.cy };
      const entered = await wk.drag('enter', { ...at2, types: { 'public.html': html, 'public.utf8-plain-text': 'Deploys are faster' } });
      await sleep(300);
      const updated = await wk.drag('update');
      await sleep(300);
      const performed = await wk.drag('perform');
      const got = await until('the drop in the page', () => run(`return frontWindow().__qaDrop;`), { timeout: 5000 }).catch(() => null);
      await wk.drag('end');
      note(`drag: enter op ${entered.operation}, update op ${updated.operation}, performed ${performed.performed}`);
      check(got, 'the page saw no drop');
      const decoded = miroDecode(got.html);
      note(`types ${JSON.stringify(got.types)}; html ${got.html.length} characters (sent ${html.length}); starts ${JSON.stringify(got.html.slice(0, 90))}`);
      note(`marker kept: ${got.html.includes('(miro-data-v1)')}; payload decodes to the same JSON: ${decoded === json}`);
      check(decoded === json, `WebKit's sanitizer changed Miro's clipboard HTML: a ⌘V from Miro in the Tauri app on macOS would not import (${got.html.slice(0, 120)})`);
    });

    await step(R, 'text: italic and bold italic from a Miro paste, and words in Arabic, Hebrew, Japanese, Korean and emoji', async (note) => {
      const before = await count();
      const { html } = miroClipboard([
        miroWidget(0, 'sticker', { ...at(0, 0), size: { width: 199, height: 228 }, text: '<p><em>italic words</em> and <strong><em>bold italic</em></strong></p>', style: '{"sbc":16775070}' }),
        miroWidget(1, 'sticker', { ...at(260, 0), size: { width: 199, height: 228 }, text: '<p>عربي עברית 日本語 한국어 😬</p>', style: '{"sbc":12188415}' }),
      ]);
      check(await pastePayload(html, 'italic words'), 'the paste was not taken');
      await until('both on the board', async () => (await count()) === before + 2, { timeout: 15000 });
      await sleep(800);
      const alive = await run(`const v = await probe(); return v.velm_edit_report();`).then(() => true, () => false);
      const crashed = wk.events.filter((e) => (e.event === 'error' || e.event === 'rejection') && /unreachable|RuntimeError|panicked/i.test(e.text || ''));
      note(`the board still answers: ${alive}; wasm errors: ${crashed.length}`);
      check(alive && crashed.length === 0, `the board stopped: ${crashed.map((e) => e.text).join(' | ')}`);
      const file = path.join(temp, 'scripts.png');
      await wk.snapshot(file).catch(() => null);
      note(`snapshot: ${file} (the Inter-only engine draws the non-Latin words and the emoji as NO GLYPH boxes: QA-4, crates/vellum-text/tests/qa_web_glyph_coverage.rs)`);
    });

    await step(R, 'Miro: a reference-size copy (596 objects, ~1 MB) pasted: time to land and to reach velmd', async (note) => {
      await openBoard(big.id);
      const { html, json } = miroClipboard(miroBigBoard());
      note(`payload ${Math.round(html.length / 1024)} KB of HTML, ${Math.round(json.length / 1024)} KB of JSON`);
      const pid = await wk.pid();
      const before = await count();
      const memory0 = await rss(pid);
      const began = Date.now();
      check(await pastePayload(html, 'Big board'), 'the paste was not taken');
      let peak = memory0;
      const landed = await until('the big paste on the board', async () => { peak = Math.max(peak, await rss(pid)); const n = await count(); return n >= before + 590 ? n : false; }, { timeout: 120000, every: 200 });
      const onBoard = Date.now() - began;
      await until('velmd has them', async () => { peak = Math.max(peak, await rss(pid)); return (await serverItems(big.id)) === landed; }, { timeout: 60000, every: 250 });
      note(`${landed - before} items on the board after ${onBoard} ms, on velmd after ${Date.now() - began} ms; WebContent memory ${mb(memory0)} -> peak ${mb(peak)}`);
      check(onBoard < 30000, `${onBoard} ms`);
    });

    const exportVia = async ({ format, scale = null, ground = null }) => {
      const mark = await run(`return savedFiles.length;`);
      const opened = await run(`const t = frontDoc().querySelector('.velm-chrome-title'); t.click(); await wait(150);
        const row = [...frontDoc().querySelectorAll('.velm-chrome-menu-row')].find((n) => n.textContent.includes('Export')); if (!row) return false; row.click(); return true;`);
      check(opened, 'no Export… row');
      await until('the export dialog', () => run(`return Boolean(frontDoc().querySelector('dialog.velm-io-dialog[open]'));`));
      const plan = await run(`const d = frontDoc().querySelector('dialog.velm-io-dialog[open]');
        d.querySelector('input[type=radio][value=${format}]').click(); await wait(150);
        { const whole = [...d.querySelectorAll('.velm-io-seg[aria-label=Export] input')].find((i) => i.value === 'board'); if (whole && !whole.checked) { whole.click(); await wait(150); } }
        ${scale ? `[...d.querySelectorAll('.velm-io-seg[aria-label=Size] input')].find((i) => i.value === '${scale}').click(); await wait(300);` : ''}
        ${ground ? `[...d.querySelectorAll('.velm-io-seg[aria-label=Background] input')].filter((i) => i.offsetParent).find((i) => i.value === '${ground}').click(); await wait(150);` : ''}
        const meta = [...d.querySelectorAll('.velm-io-meta')].map((n) => n.textContent.trim()).filter(Boolean).join(' | ');
        [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
        return meta;`);
      const began = Date.now();
      const pid = await wk.pid();
      let peak = await rss(pid);
      const memory0 = peak;
      const file = await until(`the ${format} at the host`, async () => { peak = Math.max(peak, await rss(pid)); return run(`return savedFiles[${mark}] || false;`); }, { timeout: 180000, every: 200 }).catch(() => null);
      let said = await run(`return statusText();`);
      if (!file) {
        // What the dialog itself says, when the file never left it (an error stays in the dialog).
        const inDialog = await run(`const d = frontDoc().querySelector('dialog.velm-io-dialog[open]'); if (!d) return 'no dialog open';
          const e = d.querySelector('.velm-io-error'); const busy = [...d.querySelectorAll('button')].map((b) => b.textContent.trim() + (b.disabled ? ' (disabled)' : '')).join(', ');
          return 'dialog: ' + JSON.stringify(e ? e.textContent : '') + '; buttons: ' + busy;`).catch((error) => String(error));
        said += ` | ${inDialog}`;
        const errors = wk.events.filter((e) => ['console', 'error', 'rejection'].includes(e.event) && (e.level === 'error' || e.event !== 'console')).slice(-4).map((e) => (e.text || '').slice(0, 300));
        if (errors.length) said += ` | page errors: ${errors.join(' || ')}`;
        await run(`const d = frontDoc().querySelector('dialog.velm-io-dialog[open]'); if (d) { const c = [...d.querySelectorAll('button')].find((b) => /^(Cancel|Close)$/.test(b.textContent.trim())); if (c) c.click(); else d.close(); } return true;`).catch(() => null);
      }
      return { file, ms: Date.now() - began, plan, said, memory0, peak };
    };

    await step(R, 'export: PNG, PDF, SVG, CSV and .velm through files:"host" (velm:save-file), on the retro board', async (note) => {
      await openBoard(board.id);
      const expect = { png: /^89504e47/, pdf: /^255044462d/, svg: null, csv: null, velm: null };
      const seen = {};
      for (const format of ['png', 'pdf', 'svg', 'csv', 'velm']) {
        const out = await exportVia({ format });
        seen[format] = out.file ? `${out.file.name} ${out.file.mime} ${out.file.size} B in ${out.ms} ms` : `nothing (${out.said})`;
        note(`${format}: ${seen[format]}${out.file && out.file.png ? ` ${out.file.png.width}×${out.file.png.height}` : ''}`);
        check(out.file, `${format}: no file reached the host; the board says "${out.said}"`);
        if (expect[format]) check(expect[format].test(out.file.hex), `${format}: starts ${out.file.hex}`);
        if (format === 'svg') check(/<svg|<\?xml/.test(out.file.head), 'not SVG');
        if (format === 'csv') check(out.file.size > 20 && /,/.test(out.file.head), `CSV: ${JSON.stringify(out.file.head)}`);
        if (format === 'velm') check(out.file.size > 100, 'an empty backup');
      }
      check(!wk.events.some((e) => e.event === 'download-requested'), 'a download was asked for as well');
    });

    await step(R, 'export: a PNG near the caps (the 596-object board at 4×): time, size, WebContent memory', async (note) => {
      await openBoard(big.id);
      const out = await exportVia({ format: 'png', scale: 4 });
      note(`dialog: ${out.plan}`);
      check(out.file, `no PNG reached the host; the board says "${out.said}"`);
      const { width, height } = out.file.png;
      note(`${width}×${height} (${Math.round((width * height) / 1e5) / 10} MP), ${mb(out.file.size)}, ${out.ms} ms; WebContent memory ${mb(out.memory0)} -> peak ${mb(out.peak)}`);
      check(width <= 8192 && height <= 8192 && width * height <= 20000000, 'past the caps');
      check(width * height >= 15000000, `only ${width}×${height}: not near the caps`);
      const wide = await run(`return statusText();`);
      note(`the board says: "${wide}"`);
    });
  } finally {
    const errors = wk.events.filter((e) => ['error', 'rejection', 'csp', 'process-terminated'].includes(e.event));
    await step(R, 'console: no uncaught error, CSP violation or crashed web process', async (note) => {
      const counts = new Map();
      for (const e of wk.events.filter((x) => x.event === 'console')) { const key = `console.${e.level}: ${e.text.slice(0, 160)}`; counts.set(key, (counts.get(key) || 0) + 1); }
      for (const [key, n] of counts) note(n > 1 ? `${key} ×${n}` : key);
      check(errors.length === 0, errors.map((e) => `${e.event}: ${e.text || e.directive || ''} ${e.blocked || ''}`).join('\n'));
    });
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

/**
 * The same host code inside Open Bot Code's Electron (the clone's own Electron binary running
 * `qa_electron_main.cjs`, which repeats src/main's protocol, CSP and permission set-up with OBC's
 * own modules): packaged (`codebot-app://app`) and development (`http://localhost:<port>`).
 * The question VD could not answer: does Chromium's Local Network Access stop the Velm iframe's
 * calls to velmd on 127.0.0.1? And: does an export's download reach the session?
 */
async function electronRun() {
  const electron = path.join(args.obc, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  check(fs.existsSync(electron), `no Electron at ${electron}`);
  const version = execFileSync(electron, ['-p', "'Electron ' + process.versions.electron + ', Chromium ' + process.versions.chrome"], { env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' } }).toString().trim();
  const entry = path.join(temp, 'qa_obc_main.entry.ts');
  fs.writeFileSync(entry, [
    `export { buildContentSecurityPolicy, buildVelmContentSecurityPolicy, isVelmPageUrl, policyFor } from "${args.obc}/src/main/content-security-policy";`,
    `export { canCheckRendererPermission, canRequestRendererPermission } from "${args.obc}/src/main/renderer-permissions";`,
    `export { isTrustedRendererUrl } from "${args.obc}/src/main/trusted-renderer";`,
    `export { applicationContentType } from "${args.obc}/src/main/application-content-type";`,
  ].join('\n'));
  const obcMain = path.join(temp, 'qa_obc_main.cjs');
  execFileSync(path.join(args.obc, 'node_modules', '.bin', 'esbuild'), [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${obcMain}`, '--log-level=warning'], { cwd: args.obc, stdio: 'inherit' });
  const root = makeRoot('root-electron');
  addObcHost(root);
  for (const mode of ['packaged', 'dev']) {
    const R = `electron-${mode}`;
    let origin = 'codebot-app://app';
    let devUrl = null;
    if (mode === 'dev') { const { port } = await serveRoot(root); devUrl = `http://localhost:${port}`; origin = devUrl; }
    const dataDir = path.join(temp, `data-${R}`);
    fs.mkdirSync(dataDir);
    const velmd = await startSidecar({ dataDir, origins: [origin] });
    try {
      const api = apiClient(velmd);
      const board = await api('POST', '/api/v1/boards', 'Electron board', 'text/plain');
      const out = path.join(temp, `${R}.json`);
      const config = {
        root, obcMain, out, mode, devUrl, board: board.id,
        userData: path.join(temp, `${R}-user`), downloads: path.join(temp, `${R}-downloads`),
        page: `${origin}/host-vd.html#${encodeURIComponent(JSON.stringify({ token: velmd.token, apiBase: velmd.url, scheme: 'dark', debug: true }))}`,
        velmd: { url: velmd.url, token: velmd.token },
      };
      const home = path.join(temp, 'home');
      fs.mkdirSync(home, { recursive: true });
      const child = spawn(electron, [path.join(HERE, 'qa_electron_main.cjs')], { env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8', QA_ELECTRON: JSON.stringify(config) }, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += c; });
      const code = await new Promise((resolve) => { const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('killed'); }, 270000); child.once('exit', (c) => { clearTimeout(timer); resolve(c); }); });
      children.delete(child);
      if (!fs.existsSync(out)) { results.push({ run: R, name: 'set-up', status: 'fail', error: `Electron ${version} exited ${code} with no report\n${stderr.slice(-800)}` }); continue; }
      const report = JSON.parse(fs.readFileSync(out, 'utf8'));
      console.log(`     ${version}, ${origin}`);
      for (const s of report.steps) {
        results.push({ run: R, name: s.name, status: s.status, notes: s.notes || [], error: s.error });
        console.log(`${s.status === 'ok' ? 'ok  ' : s.status === 'bug' ? 'BUG ' : 'FAIL'} [${R}] ${s.name}`);
        for (const n of s.notes || []) console.log(`     ${n}`);
        if (s.error) console.log(`     ${s.error.split('\n')[0]}`);
      }
      const consoleLines = report.log.filter((e) => e.kind === 'console' && e.level !== 'info' && e.level !== 0);
      for (const e of consoleLines.slice(0, 12)) console.log(`     console(${e.level}) ${e.frame || ''}: ${e.message.slice(0, 200)}`);
      for (const e of report.log.filter((x) => x.kind === 'render-process-gone')) console.log(`     render process gone: ${e.reason}`);
    } finally {
      await stopVelmd(velmd.child);
    }
  }
}

/** The same page from Tauri's development origin (`http://localhost:<port>`), plus `files: "host"`. */
/**
 * VF2's link cards filling themselves in (web/links.js → velmd's /api/v1/link-preview), in
 * WKWebView under `tauri://localhost`. The page is served by this script on 127.0.0.1, so nothing
 * leaves the machine. Skipped (ok, with a note) on a bundle without links.js.
 */
async function linksRun(driver) {
  const R = 'links';
  const root = makeRoot('root-links');
  const origin = 'tauri://localhost';
  const dataDir = path.join(temp, 'data-links');
  fs.mkdirSync(dataDir);
  const hits = [];
  const page = http.createServer((request, response) => {
    hits.push({ url: request.url, agent: request.headers['user-agent'] || '' });
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><head><title>Quokka page title</title><meta property="og:title" content="Quokka preview title"><meta property="og:description" content="A page the QA harness serves on loopback"></head><body>quokka</body></html>');
  });
  servers.add(page);
  const pagePort = await new Promise((resolve) => page.listen(0, '127.0.0.1', () => resolve(page.address().port)));
  const address = `http://127.0.0.1:${pagePort}/quokka.html`;
  const velmd = await startSidecar({ dataDir, origins: [origin] });
  const api = apiClient(velmd);
  const board = await api('POST', '/api/v1/boards', 'Links', 'text/plain');
  const wk = await WK.start({ driver, root });
  const run = pageRunner(wk);
  try {
    await step(R, 'a pasted address becomes a link card that fills itself in from velmd (title from the page)', async (note) => {
      if (!fs.existsSync(path.join(args.dist, 'links.js'))) { note('links.js is not in this bundle: nothing to test'); return; }
      const config = { token: velmd.token, apiBase: velmd.url, theme: 'dark', colors: OBC_DARK, font: OBC_FONT, files: 'host', debug: true };
      await wk.load(`${origin}/host.html#${encodeURIComponent(JSON.stringify(config))}`);
      await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
      await run(`hostSend('velm:open-board', { id: ${JSON.stringify(board.id)} }); return true;`);
      await until('the tab ready', () => run(`const t = shell().tabs[0]; return usable(t);`), { timeout: 60000 });
      check(await run(`return paste(${JSON.stringify(address)});`), 'paste not taken');
      await until('the card on velmd', async () => (await api('GET', '/api/v1/library')).boards.find((b) => b.id === board.id).items === 1, { timeout: 15000 });
      await until('the page fetched by velmd', () => hits.length > 0, { timeout: 15000 });
      note(`velmd fetched ${hits.map((h) => h.url).join(', ')} (${hits[0].agent.slice(0, 60)})`);
      const report = await until('the card filled', async () => { const r = await run(`return frontWindow().velmReports.links();`); return r && r.mounted && r.asked > 0 && r.out === 0 && r.wanting === 0 ? r : false; }, { timeout: 15000 }).catch(async () => run(`return frontWindow().velmReports.links();`));
      note(`links loop: ${JSON.stringify(report)}`);
      // A card's scraped title is deliberately not item text (vellum-doc ItemKind::text), so no
      // export or search carries it: the picture is the evidence.
      await run(`const v = await probe(); if (v.velm_zoom_to_fit) v.velm_zoom_to_fit(); return true;`).catch(() => null);
      await sleep(600);
      const shot = path.join(temp, 'link-card.png');
      await wk.snapshot(shot).catch(() => null);
      note(`snapshot: ${shot}`);
      // The title, as a host would see it: the board exported as SVG and as CSV through files: "host".
      await sleep(500);
      const texts = {};
      for (const format of ['svg', 'csv']) {
        const mark = await run(`return savedFiles.length;`);
        await run(`const t = frontDoc().querySelector('.velm-chrome-title'); t.click(); await wait(150); [...frontDoc().querySelectorAll('.velm-chrome-menu-row')].find((n) => n.textContent.includes('Export')).click(); return true;`);
        await until('the export dialog', () => run(`return Boolean(frontDoc().querySelector('dialog.velm-io-dialog[open]'));`));
        await run(`const d = frontDoc().querySelector('dialog.velm-io-dialog[open]'); d.querySelector('input[type=radio][value=${format}]').click(); await wait(100);
          { const whole = [...d.querySelectorAll('.velm-io-seg[aria-label=Export] input')].find((i) => i.value === 'board'); if (whole && !whole.checked) { whole.click(); await wait(100); } }
          [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click(); return true;`);
        const saved = await until(`the ${format} at the host`, () => run(`return savedFiles[${mark}] || false;`), { timeout: 15000 });
        texts[format] = saved.text || '';
        note(`${format} (${saved.size} B): ${JSON.stringify(texts[format].replace(/\s+/g, ' ').slice(0, 400))}`);
      }
      const titled = /Quokka preview title|Quokka page title/.test(texts.svg + texts.csv);
      note(`the exports name the page's title: ${titled} (a card's scraped title is not item text, so neither export carries it)`);
      check(hits.some((h) => h.url === '/quokka.html') && report && report.asked > 0 && report.out === 0, 'the card was never asked for');
    });
  } finally {
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

async function loopbackRun(driver) {
  const R = 'loopback';
  const root = makeRoot('root-loopback');
  const { port } = await serveRoot(root);
  const origin = `http://localhost:${port}`;
  const dataDir = path.join(temp, 'data-loopback');
  fs.mkdirSync(dataDir);
  const velmd = await startSidecar({ dataDir, origins: [origin] });
  const api = apiClient(velmd);
  const board = await api('POST', '/api/v1/boards', 'Loop', 'text/plain');
  const wk = await WK.start({ driver, root });
  const run = pageRunner(wk);
  try {
    await step(R, `handshake and a board under ${origin} (files: "host")`, async (note) => {
      const config = { token: velmd.token, apiBase: velmd.url, theme: 'dark', colors: OBC_DARK, font: OBC_FONT, debug: true, files: 'host' };
      await wk.load(`${origin}/host.html#${encodeURIComponent(JSON.stringify(config))}`);
      await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
      await run(`hostSend('velm:open-board', { id: ${JSON.stringify(board.id)} }); return true;`);
      await until('the tab ready', () => run(`const t = shell().tabs[0]; return usable(t);`), { timeout: 60000 });
      check(await run(`return paste('over loopback');`), 'paste not taken');
      await until('the edit on velmd', async () => (await api('GET', '/api/v1/library')).boards.find((b) => b.id === board.id).items === 1, { timeout: 15000 });
      note(await run(`return velmWindow().location.origin + ' ' + frontWindow().velmReports.theme();`));
    });
    await step(R, 'export through the host: velm:save-file carries the SVG bytes to the host', async (note) => {
      await run(`const t = frontDoc().querySelector('.velm-chrome-title'); t.click(); await wait(150); [...frontDoc().querySelectorAll('.velm-chrome-menu-row')].find((n) => n.textContent.includes('Export')).click(); return true;`);
      await until('the export dialog', () => run(`return Boolean(frontDoc().querySelector('dialog.velm-io-dialog[open]'));`));
      await run(`const d = frontDoc().querySelector('dialog.velm-io-dialog[open]'); d.querySelector('input[type=radio][value=svg]').click(); await wait(100); [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click(); return true;`);
      const saved = await until('the file at the host', () => run(`return savedFiles[0] || false;`), { timeout: 15000 });
      note(`${saved.name} ${saved.mime} ${saved.size} bytes, starts ${JSON.stringify(saved.head.slice(0, 20))}`);
      check(saved.mime === 'image/svg+xml' && /<svg|<\?xml/.test(saved.head), JSON.stringify(saved));
      check(!wk.events.some((e) => e.event === 'download-requested'), 'a download was also asked for');
    });
  } finally {
    const errors = wk.events.filter((e) => ['error', 'rejection', 'csp', 'process-terminated'].includes(e.event));
    await step(R, 'console: no uncaught error or CSP violation', async () => {
      check(errors.length === 0, errors.map((e) => `${e.event}: ${e.text || e.directive || ''} ${e.blocked || ''}`).join('\n'));
    });
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

/** The CSP header protocol.md §1 says a host server may send with /velm/ files: is it enough? */
async function cspRun(driver) {
  const R = 'csp';
  const root = makeRoot('root-csp');
  const origin = 'tauri://localhost';
  const dataDir = path.join(temp, 'data-csp');
  fs.mkdirSync(dataDir);
  const velmd = await startSidecar({ dataDir, origins: [origin] });
  const api = apiClient(velmd);
  const board = await api('POST', '/api/v1/boards', 'Strict', 'text/plain');
  const csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:*; img-src 'self' data: blob:; font-src 'self'; frame-src 'self'";
  const wk = await WK.start({ driver, root, csp });
  const run = pageRunner(wk);
  try {
    await step(R, 'protocol.md §1 header CSP on every HTML page: library, a board, an edit, a picture', async (note) => {
      const config = { token: velmd.token, apiBase: velmd.url, theme: 'dark', colors: OBC_DARK, font: OBC_FONT, debug: true };
      await wk.load(`${origin}/host.html#${encodeURIComponent(JSON.stringify(config))}`);
      await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
      await run(`hostSend('velm:open-board', { id: ${JSON.stringify(board.id)} }); return true;`);
      await until('the tab ready', () => run(`const t = shell().tabs[0]; return usable(t);`), { timeout: 60000 });
      check(await run(`return paste('under a strict CSP');`), 'paste not taken');
      await until('the edit on velmd', async () => (await api('GET', '/api/v1/library')).boards.find((b) => b.id === board.id).items === 1, { timeout: 15000 });
      const violations = wk.events.filter((e) => e.event === 'csp');
      for (const v of violations) note(`violation: ${v.directive} ${v.blocked} (${(v.href || '').replace(/\?.*/, '')})`);
      check(violations.length === 0, `${violations.length} CSP violations`);
    });
  } finally {
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

/** Frames per second in WKWebView: idle, panning, and a heavier board; same-origin as designed. */
async function fpsRun(driver) {
  const R = 'fps';
  const root = makeRoot('root-fps');
  const origin = 'tauri://localhost';
  const dataDir = path.join(temp, 'data-fps');
  fs.mkdirSync(dataDir);
  const velmd = await startSidecar({ dataDir, origins: [origin] });
  const api = apiClient(velmd);
  const board = await api('POST', '/api/v1/boards', 'Speed', 'text/plain');
  const wk = await WK.start({ driver, root });
  const run = pageRunner(wk);
  const seconds = args.fpsSeconds;
  const measure = (pan) => run(`
    const w = frontWindow();
    if (!w.__qaFrames) { w.__qaFrames = { n: 0, t: [] }; const proto = w.GPUCanvasContext.prototype; const original = proto.getCurrentTexture; proto.getCurrentTexture = function () { w.__qaFrames.n += 1; w.__qaFrames.t.push(w.performance.now()); return original.call(this); }; }
    const canvas = w.document.getElementById('canvas'); const r = canvas.getBoundingClientRect();
    w.__qaFrames.t.length = 0; const n0 = w.__qaFrames.n; const t0 = w.performance.now();
    let raf = 0; let k = 0;
    if (${pan}) { const tick = () => { k++; canvas.dispatchEvent(new w.WheelEvent('wheel', { deltaX: Math.sin(k / 30) * 12, deltaY: Math.cos(k / 30) * 12, deltaMode: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true })); raf = w.requestAnimationFrame(tick); }; raf = w.requestAnimationFrame(tick); }
    await wait(${seconds * 1000});
    w.cancelAnimationFrame(raf);
    const t = w.__qaFrames.t.slice(); const dts = t.slice(1).map((x, i) => x - t[i]).sort((a, b) => a - b);
    const q = (p) => dts.length ? Math.round(dts[Math.min(dts.length - 1, Math.floor(p * dts.length))] * 100) / 100 : null;
    return { fps: Math.round(((w.__qaFrames.n - n0) * 1000) / (w.performance.now() - t0) * 10) / 10, median: q(0.5), p95: q(0.95), worst: dts.length ? Math.round(dts.at(-1) * 100) / 100 : null, items: (await editReport()).items };`, (seconds + 20) * 1000);
  try {
    await step(R, `render rate of a board tab (getCurrentTexture per second, ${seconds} s each)`, async (note) => {
      const config = { token: velmd.token, apiBase: velmd.url, theme: 'dark', colors: OBC_DARK, font: OBC_FONT, debug: true };
      await wk.load(`${origin}/host.html#${encodeURIComponent(JSON.stringify(config))}`);
      await until('velm:ready', () => run(`return hostLog.some((m) => m.type === 'velm:ready');`), { timeout: 30000 });
      await run(`hostSend('velm:open-board', { id: ${JSON.stringify(board.id)} }); return true;`);
      await until('the tab ready', () => run(`const t = shell().tabs[0]; return usable(t);`), { timeout: 60000 });
      const screens = await run(`return { dpr: devicePixelRatio, w: innerWidth, h: innerHeight };`);
      note(`view ${screens.w}×${screens.h} at ${screens.dpr}×`);
      const empty = await measure(false);
      note(`empty board, idle: ${JSON.stringify(empty)}`);
      for (let i = 0; i < 12; i++) await run(`paste('Sticky number ${i} with a few words of text on it');`);
      // Double the board six times: select all, duplicate.
      for (let i = 0; i < 6; i++) await run(`const v = await probe(); v.velm_select_all(); await wait(50); (v.duplicate_selection || v.velm_duplicate_selection)(); await wait(150); return true;`);
      await run(`const v = await probe(); v.velm_clear_selection && v.velm_clear_selection(); (v.fit_board || (() => {}))(); return true;`);
      await sleep(1500);
      const idle = await measure(false);
      note(`board with ${idle.items} items, idle: ${JSON.stringify(idle)}`);
      const pan = await measure(true);
      note(`board with ${pan.items} items, panning every frame: ${JSON.stringify(pan)}`);
      check(empty.fps > 55 && idle.fps > 55, 'under 55 fps');
    });
  } finally {
    await wk.quit();
    await stopVelmd(velmd.child);
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const driver = compileDriver();
  if (wants('tauri')) await tauriRun(driver).catch((e) => results.push({ run: 'tauri', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('vd') && args.obc) await vdRun(driver).catch((e) => results.push({ run: 'vd', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('ready') && args.obc) await readyRun(driver).catch((e) => results.push({ run: 'ready', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('io')) await ioRun(driver).catch((e) => results.push({ run: 'io', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('electron') && args.obc) await electronRun().catch((e) => results.push({ run: 'electron', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('export')) await exportRun(driver).catch((e) => results.push({ run: 'export', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('links')) await linksRun(driver).catch((e) => results.push({ run: 'links', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('loopback')) await loopbackRun(driver).catch((e) => results.push({ run: 'loopback', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('csp')) await cspRun(driver).catch((e) => results.push({ run: 'csp', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
  if (wants('fps')) await fpsRun(driver).catch((e) => results.push({ run: 'fps', name: 'set-up', status: 'fail', error: String(e.stack || e) }));
}

try {
  await main();
} finally {
  await Promise.all([...children].map((child) => { child.kill('SIGKILL'); return null; }));
  for (const server of servers) server.close();
  fs.writeFileSync(path.join(temp, 'results.json'), JSON.stringify(results, null, 2));
  const fails = results.filter((r) => r.status === 'fail').length;
  const bugs = results.filter((r) => r.status === 'bug').length;
  console.log(`# ${results.length} steps: ${results.length - fails - bugs} ok, ${fails} failed, ${bugs} known bugs reproduced`);
  for (const r of results.filter((x) => x.status !== 'ok')) console.log(`#   ${r.status.toUpperCase()} [${r.run}] ${r.name}: ${String(r.error).split('\n')[0]}`);
  if (args.keep) console.log(`# kept: ${temp}`);
  else fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exitCode = fails || (args.strict && bugs) ? 1 : 0;
}
