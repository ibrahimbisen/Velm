// QA-VELM: Open Bot Code's Electron session around the Velm iframe, without the app: Electron's
// own binary from the OBC clone runs this file as its main script. It repeats, one to one, what
// src/main does for the Velm tab, using OBC's own modules (bundled by qa_wkwebview.mjs):
//   - `codebot-app` registered with the app's privileges (standard, secure, supportFetchAPI) and
//     served like `configureApplicationProtocol` (applicationContentType, no-store, nosniff, the
//     Velm policy on /velm/ HTML);
//   - the app's CSP by `policyFor` in `onHeadersReceived` (`configureContentSecurityPolicy`);
//   - the permission handlers of `configureRendererPermissions` (`renderer-permissions.ts`);
//   - the main window's webPreferences (contextIsolation, sandbox, webSecurity).
// Added for the test only: every permission check and request is logged; a `will-download`
// handler records a download and saves it into a temp folder (the app has none: Electron would
// show its save panel, which must not open on this Mac during a test); network errors logged.
// The window is never shown (`show: false`), userData is a temp folder, the Dock icon is hidden.
//
// Config: JSON in QA_ELECTRON (root, obcMain, out, userData, downloads, mode, devUrl, page,
// velmd {url, token}, board).
'use strict';
const { app, BrowserWindow, protocol, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const config = JSON.parse(process.env.QA_ELECTRON);
if (config.mode === 'dev') process.env.ELECTRON_RENDERER_URL = config.devUrl;
else delete process.env.ELECTRON_RENDERER_URL;
app.setPath('userData', config.userData);
app.setPath('sessionData', config.userData);
if (app.dock) app.dock.hide();
app.commandLine.appendSwitch('disable-features', 'FedCm'); // src/main/index.ts does the same

protocol.registerSchemesAsPrivileged([
  { scheme: 'codebot-app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const obc = require(config.obcMain);
const log = [];
const note = (entry) => log.push({ t: Date.now(), ...entry });
const results = { steps: [], log };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, probe, timeout = 20000, every = 100) {
  const began = Date.now();
  let last;
  for (;;) {
    try { last = await probe(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() - began > timeout) throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
    await sleep(every);
  }
}

async function step(name, body) {
  const entry = { name, status: 'ok', notes: [] };
  results.steps.push(entry);
  try { await body((text) => entry.notes.push(text)); } catch (error) { entry.status = error.bug ? 'bug' : 'fail'; entry.error = String(error.message || error); }
}

function bug(id, message) { const error = new Error(`${id}: ${message}`); error.bug = id; return error; }

app.whenReady().then(async () => {
  const s = session.defaultSession;
  const rendererRoot = config.root;
  s.protocol.handle('codebot-app', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'app') return new Response('Not found', { status: 404 });
      const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
      const filePath = path.resolve(rendererRoot, `.${pathname}`);
      const candidate = path.relative(rendererRoot, filePath);
      if (candidate.startsWith('..') || path.isAbsolute(candidate)) return new Response('Not found', { status: 404 });
      const contentType = obc.applicationContentType(filePath);
      return new Response(fs.readFileSync(filePath), {
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ...(contentType.startsWith('text/html') && obc.isVelmPageUrl(request.url) ? { 'Content-Security-Policy': obc.buildVelmContentSecurityPolicy() } : {}),
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  const policy = obc.buildContentSecurityPolicy(config.mode !== 'dev', undefined, null);
  s.webRequest.onHeadersReceived((details, callback) => {
    const chosen = obc.policyFor(details, policy, (url) => obc.isTrustedRendererUrl(url));
    if (chosen === null) { callback(details.responseHeaders === undefined ? {} : { responseHeaders: details.responseHeaders }); return; }
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [chosen] } });
  });
  s.webRequest.onErrorOccurred((details) => note({ kind: 'net-error', url: details.url.slice(0, 120), error: details.error, resourceType: details.resourceType }));
  s.webRequest.onCompleted({ urls: ['http://127.0.0.1/*', 'http://127.0.0.1:*/*'] }, (details) => note({ kind: 'velmd', method: details.method, url: details.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, '').slice(0, 80), status: details.statusCode }));
  s.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const allowed = obc.canCheckRendererPermission(permission, requestingOrigin, details);
    note({ kind: 'permission-check', permission, requestingOrigin, isMainFrame: details.isMainFrame, allowed });
    return allowed;
  });
  s.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = ('mediaTypes' in details ? details.mediaTypes : undefined) || [];
    const allowed = obc.canRequestRendererPermission(permission, { requestingUrl: details.requestingUrl, isMainFrame: details.isMainFrame, mediaTypes });
    note({ kind: 'permission-request', permission, requestingUrl: String(details.requestingUrl).slice(0, 80), isMainFrame: details.isMainFrame, allowed });
    callback(allowed);
  });
  s.on('will-download', (_event, item) => {
    note({ kind: 'will-download', name: item.getFilename(), mime: item.getMimeType(), url: item.getURL().slice(0, 40) });
    fs.mkdirSync(config.downloads, { recursive: true });
    item.setSavePath(path.join(config.downloads, item.getFilename()));
    item.once('done', (_e, state) => note({ kind: 'download-done', state, bytes: item.getReceivedBytes() }));
  });

  const win = new BrowserWindow({
    show: false, width: 1280, height: 800,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('console-message', (event, level, message) => {
    const details = event && typeof event === 'object' && 'message' in event ? event : { level, message };
    note({ kind: 'console', level: details.level, message: String(details.message).slice(0, 300), frame: details.frame ? String(details.frame.url).replace(/\?.*/, '').slice(-40) : undefined });
  });
  win.webContents.on('render-process-gone', (_e, details) => note({ kind: 'render-process-gone', reason: details.reason }));

  const main = (code) => win.webContents.executeJavaScript(code, true);
  const frameNamed = (part) => win.webContents.mainFrame.framesInSubtree.find((f) => f.url.includes(part)) || null;
  const inFrame = async (part, code) => { const frame = frameNamed(part); if (!frame) throw new Error(`no frame ${part}`); return frame.executeJavaScript(code, true); };

  const api = async (route) => (await fetch(new URL(route, `${config.velmd.url}/`), { headers: { authorization: `Bearer ${config.velmd.token}` } })).json();
  const items = async () => (await api('/api/v1/library')).boards.find((b) => b.id === config.board).items;

  try {
    await win.loadURL(config.page);
    await step('handshake: VD host code in the main frame, Velm in a same-origin subframe, velm:ready', async (say) => {
      await until('velm:ready', () => main(`hostLog.some((m) => m.type === 'velm:ready')`), 30000);
      say(`origin ${await main('location.origin')}; messages ${(await main('hostLog.map((m) => m.type).join(" ")'))}`);
      const errors = await main(`JSON.stringify(hostLog.filter((m) => m.type === 'velm:error'))`);
      if (errors !== '[]') throw new Error(errors);
    });
    await step('Local Network Access: the library page reached velmd on 127.0.0.1 with the token', async (say) => {
      const listed = await until('cards', () => inFrame('/velm/boards.html', `document.querySelectorAll('.velm-lib-card').length`), 15000).catch(() => 0);
      const calls = log.filter((e) => e.kind === 'velmd');
      const asked = log.filter((e) => e.kind === 'permission-request' || (e.kind === 'permission-check' && !/^(media|clipboard|geolocation|notifications|background-sync|accessibility-events|fullscreen)/.test(e.permission)));
      const blocked = log.filter((e) => e.kind === 'net-error' && /127\.0\.0\.1/.test(e.url));
      say(`${listed} cards; velmd answered ${calls.map((c) => `${c.method} ${c.url} ${c.status}`).slice(0, 4).join(', ')}`);
      say(`permission asks: ${asked.map((e) => `${e.kind} ${e.permission} main=${e.isMainFrame} -> ${e.allowed}`).join('; ') || 'none'}`);
      say(`blocked requests to 127.0.0.1: ${blocked.map((e) => `${e.url} ${e.error}`).join('; ') || 'none'}`);
      if (!listed) throw new Error('the library listed no board');
    });
    await step('board: openBoard -> ready (WebGPU in a hidden window); a paste reaches velmd', async (say) => {
      await main(`hostBridge.openBoard(${JSON.stringify(config.board)}); true`);
      const state = await until('the tab', () => inFrame('/velm/boards.html', `(() => { const t = window.velmShell.tabs[0]; return t && (t.state === 'ready' || t.state === 'failed') ? t.state : false; })()`), 60000);
      say(`tab ${state}; ${await inFrame('/velm/boards.html', `JSON.stringify(window.velmShell.tabs.map((t) => t.state))`)}`);
      if (state !== 'ready') throw new Error(`tab ${state}: ${await main(`JSON.stringify(hostLog.filter((m) => m.type === 'velm:error'))`)}`);
      // velm:ready comes before the board's paste listener and tools (QA-6): wait for the tools.
      await until('the tools', () => inFrame('/velm/index.html', `Boolean(document.querySelector('button[aria-label="Pen"]'))`), 20000);
      const before = await items();
      await inFrame('/velm/index.html', `(() => { const d = new DataTransfer(); d.setData('text/plain', 'from Electron'); const e = new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }); document.dispatchEvent(e); return e.defaultPrevented; })()`);
      await until('the edit on velmd', async () => (await items()) === before + 1, 15000);
    });
    await step('export: Board menu > Export… > SVG (no files:"host"): does the download reach the session?', async (say) => {
      await inFrame('/velm/index.html', `(async () => { document.querySelector('.velm-chrome-title').click(); await new Promise((r) => setTimeout(r, 150)); [...document.querySelectorAll('.velm-chrome-menu-row')].find((n) => n.textContent.includes('Export')).click(); return true; })()`);
      await until('the dialog', () => inFrame('/velm/index.html', `Boolean(document.querySelector('dialog.velm-io-dialog[open]'))`));
      await inFrame('/velm/index.html', `(async () => { const d = document.querySelector('dialog.velm-io-dialog[open]'); d.querySelector('input[type=radio][value=svg]').click(); await new Promise((r) => setTimeout(r, 100)); [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click(); return true; })()`);
      const download = await until('will-download', () => log.find((e) => e.kind === 'will-download'), 8000).catch(() => null);
      await sleep(800);
      const said = await inFrame('/velm/index.html', `(document.getElementById('velm-status') || {}).textContent || ''`);
      const csp = log.filter((e) => e.kind === 'console' && /Content Security Policy|frame-src/i.test(e.message));
      say(`will-download: ${download ? `${download.name} ${download.mime}` : 'no'}; done: ${JSON.stringify(log.find((e) => e.kind === 'download-done') || null)}; CSP messages: ${csp.length}; the board says "${said}"`);
      if (!download) throw new Error('the download never reached the session');
    });
    await step('flush: hostBridge.flush() resolves nothing unsaved', async () => {
      const unsaved = await main(`hostBridge.flush()`);
      if (unsaved !== false) throw new Error(`unsaved ${unsaved}`);
    });
  } catch (error) {
    results.steps.push({ name: 'set-up', status: 'fail', error: String(error.stack || error) });
  } finally {
    fs.writeFileSync(config.out, JSON.stringify(results, null, 2));
    app.exit(0);
  }
});
setTimeout(() => { try { fs.writeFileSync(config.out, JSON.stringify({ ...results, timeout: true }, null, 2)); } catch { /* */ } app.exit(3); }, 240000);
