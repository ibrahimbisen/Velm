// QA-VELM, QA-6 (docs/embed/qa-velm.md): a board tab says `velm:ready` before it can take an
// edit, and a paste in that moment is lost without a word.
//
// web/viewer.js posts `velm:ready` as soon as the board has drawn, and only after that imports
// pictures.js (the page's paste listener) and tools.js (whose `set_editing(true)` turns editing
// on). A paste in between is lost twice over: before pictures.js there is no listener at all;
// between the two, pictures.js takes the paste (preventDefault) and the wasm's
// `velm_paste_text` answers 0 ("this board is not editable"), which pictures.js ignores — so
// nothing is made and nothing is said. Reproduced in WKWebView by `qa_wkwebview.mjs --only ready`
// (a paste in the same task as the tab's ready, and 100 ms after it with tools.js 400 ms late),
// and first seen as a flaky `vd` step.
//
// This test reads the order in viewer.js. Open bug, so it is a todo unless QA_STRICT=1.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const strict = process.env.QA_STRICT === '1';
const viewer = fs.readFileSync(new URL('../viewer.js', import.meta.url), 'utf8');

test('a board tab says velm:ready only once its paste listener and tools are mounted', { todo: strict ? false : 'QA-6 open bug' }, () => {
  const ready = viewer.indexOf("host.post('velm:ready'");
  const tools = viewer.indexOf('mountTools(velm');
  const pictures = viewer.indexOf('mountPictures(velm');
  assert.ok(ready > 0 && tools > 0 && pictures > 0, 'viewer.js no longer has these three: re-read QA-6');
  assert.ok(ready > tools && ready > pictures, 'viewer.js posts velm:ready before it mounts pictures.js and tools.js');
});
