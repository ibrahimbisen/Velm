#!/usr/bin/env node
// The web client in a real browser, against a real velmd: the library's filing, the board tabs,
// the theme, and the host protocol (`docs/embed/protocol.md`) — the parts `node --test` can
// only check in pieces.
//
//   node web/tests/e2e.mjs --velmd <path to velmd> [--chrome <path>] [--dist web/dist]
//                          [--headed] [--keep] [--only hosted|standalone]
//
// Needs a built bundle (`scripts/build-web.sh`) and a built velmd (`cargo build -p velmd`).
// Only Node's own modules: Chrome is driven over the DevTools protocol with Node's WebSocket.
//
// ⚠ It never touches a real Velm folder. Every folder it uses — two velmd data folders and a
// Chrome profile — is made under the system's temporary directory and removed at the end
// (`--keep` keeps them, with the screenshots, and prints where).
//
// What it runs:
// - **hosted** — a host page on one origin frames `boards.html?embed=1`, and velmd runs as a
//   sidecar on another origin with a token, as Open Bot Code runs it. The host answers the
//   handshake, then the test files boards through the real menus and dialogs, opens boards in
//   tabs, switches the theme live, asks for a flush, restarts velmd on a new port and token,
//   and checks the token never reaches a URL or storage.
// - **standalone** — velmd serves the bundle itself on loopback with no token, and the library
//   opens a board in a tab with no host above it.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    console.log(`FAIL ${name}\n     ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n     ') : error}`);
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
      hostSend('velm:file-saved', { id: data.id, saved: true });
    }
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
async function startSidecar({ dataDir, appOrigin, web = null }) {
  const token = randomBytes(32).toString('hex');
  const argv = ['serve', '--sidecar', '--data-dir', dataDir, '--port', '0', '--app-origin', appOrigin];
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
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject, method }));
  }

  close() {
    this.socket.close();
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
      console.log(`     ${ratio}x: zoom ${m.fields[0].toFixed(4)} device, ${m.fields[3].toFixed(4)} css; readout "${m.readout.trim()}"; ${m.islands.length} islands clear`);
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

  await step('hosted: Import from Miro opens the desktop\'s four-step panel', async () => {
    check(await run(page, `const b = velmDoc().getElementById('velm-import-open'); if (!b || b.hidden) return false; b.click(); return true;`), 'no Import from Miro button');
    await until('the panel', () => run(page, `const p = velmDoc().getElementById('velm-import'); return Boolean(p && !p.hidden && p.querySelector('.velm-import-steps'));`));
    await screenshot(page, 'hosted-import-panel');
  });

  await step('hosted: closing a tab with its button', async () => {
    const before = await run(page, `return velmWindow().velmShell.tabs.length;`);
    await run(page, `velmDoc().querySelectorAll('.velm-tab-close')[0].click(); return true;`);
    await until('one tab fewer', () => run(page, `return velmWindow().velmShell.tabs.length === ${before - 1};`));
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

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const chrome = await launchChrome();
  try {
    if (!args.only || args.only === 'hosted') await hostedRun(chrome.cdp);
    if (!args.only || args.only === 'standalone') await standaloneRun(chrome.cdp);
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
    chrome.cdp.close();
    // Waited for: its profile is removed next, and Chrome writes to it until it has gone.
    await endChild(chrome.child);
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
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      console.log(`# could not remove ${temp}: ${error.code || error.message}`);
    }
  }
}
console.log(failures ? `# ${failures} failed` : '# all passed');
process.exitCode = failures ? 1 : 0;
