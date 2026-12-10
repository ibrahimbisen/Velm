// QA-VELM, QA-1 (docs/embed/qa-velm.md): in WKWebView (Open Bot Code's Tauri app on macOS) an
// export from a board tab saves nothing, and the board still says "Exported <name>.".
//
// The tab (index.html) is a frame of boards.html. Without `files: "host"`, export.js saves
// through `<a download href="blob:…">` in the tab. WebKit treats that download as a navigation
// of the tab's frame and checks it against the *embedding* page's `frame-src`; boards.html allowed
// only 'self', so WebKit refused it ("Refused to load blob:… because it does not appear in the
// frame-src directive") and no download was ever asked for. Chromium does not apply frame-src to
// a download, so Chrome and Electron save the file. Reproduced end to end by
// `qa_wkwebview.mjs` (runs `tauri` and `vd`); a WebKit matrix of the same rule is in its notes.
//
// Fixed by VA in the 18:04 bundle (boards.html: `frame-src 'self' blob:`), confirmed in WKWebView:
// the download is asked for again. Kept as a regression test. What remains is QA-2 (the shell).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';


/** The directives of a page's `<meta http-equiv="Content-Security-Policy">`, as lists. */
function policyOf(page) {
  const html = fs.readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
  const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
  assert.ok(meta, `${page} carries no CSP meta`);
  return Object.fromEntries(meta[1].split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const [name, ...sources] = part.split(/\s+/);
    return [name, sources];
  }));
}

test('boards.html lets a board tab hand a blob: download to WebKit (frame-src allows blob:)', () => {
  const policy = policyOf('boards.html');
  const frame = policy['frame-src'] || policy['child-src'] || policy['default-src'] || [];
  assert.ok(frame.includes('blob:'), `boards.html frame-src is "${frame.join(' ')}": WebKit refuses the tab's <a download href=blob:>`);
});

test('the policy QA-1 needs keeps frames to the bundle and blob: only', () => {
  const policy = policyOf('boards.html');
  const frame = policy['frame-src'] || [];
  assert.ok(frame.includes("'self'"), 'the tabs are same-origin frames');
  for (const source of frame) assert.ok(["'self'", 'blob:'].includes(source), `frame-src would also allow ${source}`);
});
