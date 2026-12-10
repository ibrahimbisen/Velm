// `web/export.js` under `node --test`: its pure parts, and its two pipelines driven against a
// fake board module that answers the way `crates/vellum-web/src/download/*.rs` does — so the
// tile stitching, the busy retries and the order of the calls are checked without a GPU.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PDF_NEEDS_FRAMES,
  apiBaseFrom,
  authHeaders,
  blobUrl,
  defaultScope,
  describePlan,
  doneSentence,
  exportData,
  exportPng,
  exportVector,
  failedSentence,
  fileName,
  outcomeSentence,
  pictureLoader,
  pictureSize,
  resolveApiBase,
  saveFile,
  say,
  stitch,
  untilFree,
} from '../export.js';
import { decode } from './decode-png.mjs';

const fastWin = { setTimeout: (fn) => setTimeout(fn, 0) };

test('file names come from the title, made safe for every file system', () => {
  assert.equal(fileName('Engine bay', 'png'), 'Engine bay.png');
  assert.equal(fileName('a/b\\c:d*e?f"g<h>i|j', 'csv'), 'a-b-c-d-e-f-g-h-i-j.csv');
  assert.equal(fileName('  two\n\tlines  ', 'svg'), 'two lines.svg');
  assert.equal(fileName('...hidden', 'pdf'), 'hidden.pdf');
  assert.equal(fileName('ends with dots...', 'pdf'), 'ends with dots.pdf');
  assert.equal(fileName('', 'velm'), 'Velm board.velm');
  assert.equal(fileName(null, 'velm'), 'Velm board.velm');
  assert.equal(fileName('Şantiye planı — 2026', 'png'), 'Şantiye planı — 2026.png');
  const long = fileName('é'.repeat(300), 'png');
  assert.equal(Array.from(long).length, 104, 'clipped to 100 code points plus the extension');
});

test('a picture is decoded at the size its slot needs, never larger than the file or the ceiling', () => {
  // Contained in a 100 × 100 slot: the long side fits.
  assert.deepEqual(pictureSize([1000, 500], [100, 100], false), [100, 50]);
  // Covering the same slot: the short side fills it.
  assert.deepEqual(pictureSize([1000, 500], [100, 100], true), [200, 100]);
  // A slot larger than the file: the file's own size, not an upscale.
  assert.deepEqual(pictureSize([300, 200], [3000, 2000], false), [300, 200]);
  // A huge file in a huge slot: the screen's 2048 ceiling.
  assert.deepEqual(pictureSize([8000, 4000], [8000, 4000], false), [2048, 1024]);
  // Never zero.
  assert.deepEqual(pictureSize([1000, 10], [1, 1], false), [1, 1]);
  assert.equal(pictureSize([0, 10], [10, 10], false), null);
});

test('stitch copies a tile into its band at its column, row by row', () => {
  const band = new Uint8Array(5 * 2 * 4);
  const tile = Uint8Array.from({ length: 2 * 2 * 4 }, (_, i) => i + 1);
  stitch(band, 5, tile, 2, 2, 3);
  assert.deepEqual([...band.subarray(12, 20)], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([...band.subarray(32, 40)], [9, 10, 11, 12, 13, 14, 15, 16]);
  assert.throws(() => stitch(band, 5, tile.subarray(0, 8), 2, 2, 0), /smaller/);
  assert.throws(() => stitch(band, 5, tile, 2, 2, 4), /does not fit/);
});

test('the API base comes from the blob base, and a static page has none', () => {
  assert.equal(apiBaseFrom('/api/v1/blobs/', 'http://127.0.0.1:7878/index.html?board=x'), 'http://127.0.0.1:7878/');
  assert.equal(apiBaseFrom('http://127.0.0.1:51000/api/v1/blobs/', 'tauri://localhost/velm/index.html'), 'http://127.0.0.1:51000/');
  assert.equal(apiBaseFrom('https://h.example/velm/api/v1/blobs/', 'https://h.example/velm/index.html'), 'https://h.example/velm/');
  assert.equal(apiBaseFrom('./blobs/', 'http://localhost/index.html'), null);
  assert.equal(apiBaseFrom(null, 'http://localhost/'), null);
});

test('a token travels as a header and only when there is one; a blob URL is the screen’s', () => {
  assert.deepEqual(authHeaders(null), {});
  assert.deepEqual(authHeaders('s3cret', { 'Content-Type': 'text/html' }), {
    'Content-Type': 'text/html',
    Authorization: 'Bearer s3cret',
  });
  assert.equal(blobUrl('/api/v1/blobs/', 'ab12', '?token=t'), '/api/v1/blobs/ab12?token=t');
  assert.equal(blobUrl('http://h/api/v1/blobs/', 'ab12', ''), 'http://h/api/v1/blobs/ab12');
});

test('the dialog opens on the selection when there is one — the desktop’s rule — unless asked otherwise', () => {
  assert.equal(defaultScope(0), 'board');
  assert.equal(defaultScope(3), 'selection');
  assert.equal(defaultScope(3, 'board'), 'board');
  assert.equal(defaultScope(0, 'selection'), 'board');
  assert.equal(defaultScope(2, 'selection'), 'selection');
});

test('the plan and the toasts are said in sentences', () => {
  assert.deepEqual(describePlan({ ok: true, width: 4000, height: 2400, limited: null }), {
    size: '4,000 × 2,400 pixels',
    note: '',
  });
  assert.match(describePlan({ ok: true, width: 8192, height: 100, limited: 'edge' }).note, /8,192/);
  assert.match(describePlan({ ok: true, width: 5000, height: 4000, limited: 'area' }).note, /20 megapixels/);
  assert.equal(describePlan({ ok: false, error: 'There is nothing on this board to export.' }).note,
    'There is nothing on this board to export.');
  assert.equal(doneSentence('png', 'Board.png'), 'Exported Board.png.');
  assert.equal(doneSentence('velm', 'Board.velm'), 'Backed up to Board.velm.');
  assert.match(doneSentence('svg', 'Board.svg', 1), /1 picture could not be loaded, so a placeholder stands in for it/);
  assert.match(doneSentence('pdf', 'Board.pdf', 3), /3 pictures could not be loaded, so placeholders stand in for them/);
});

test('untilFree waits out a busy board, and says so when it never frees', async () => {
  let calls = 0;
  const answer = await untilFree(fastWin, () => (++calls < 3 ? '{"ok":false,"error":"busy"}' : '{"ok":true,"n":1}'));
  assert.deepEqual(answer, { ok: true, n: 1 });
  assert.equal(calls, 3);
  await assert.rejects(untilFree(fastWin, () => '{"ok":false,"error":"busy"}', 2), /stayed busy/);
  await assert.rejects(untilFree(fastWin, () => { throw new Error('unreachable'); }), /stopped answering/);
  await assert.rejects(untilFree(fastWin, () => 'not json'), /cannot read/);
  const refusal = await untilFree(fastWin, () => '{"ok":false,"error":"Nothing is selected."}');
  assert.equal(refusal.error, 'Nothing is selected.');
});

/**
 * A fake board module drawing `picture` (width × height RGBA) in tiles of `tile` pixels, the
 * way `raster.rs` plans and reads them, recording every call.
 */
function fakeRaster(picture, width, height, tile, { busyOnce = false, pictures = [] } = {}) {
  const columns = Math.ceil(width / tile);
  const rows = Math.ceil(height / tile);
  const log = [];
  let reading = null;
  let busy = busyOnce;
  return {
    log,
    velm_raster_plan(options) {
      log.push(['plan', JSON.parse(options)]);
      return JSON.stringify({
        ok: true, width, height, tiles: columns * rows, columns, rows, tile: [tile, tile],
        scale: 1, asked: 1, limited: null,
      });
    },
    velm_raster_tile_pictures(index) {
      log.push(['pictures', index]);
      return JSON.stringify(index === 0 ? pictures : []);
    },
    velm_raster_put_picture(hash, w, h, rgba) {
      log.push(['put', hash, w, h, rgba.length]);
      return rgba.length === w * h * 4;
    },
    velm_raster_render(index) {
      log.push(['render', index]);
      if (busy) {
        busy = false;
        return 'busy';
      }
      const x0 = (index % columns) * tile;
      const y0 = Math.floor(index / columns) * tile;
      const w = Math.min(tile, width - x0);
      const h = Math.min(tile, height - y0);
      reading = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        reading.set(picture.subarray(((y0 + y) * width + x0) * 4, ((y0 + y) * width + x0 + w) * 4), y * w * 4);
      }
      return '';
    },
    async velm_raster_read() {
      log.push(['read']);
      const out = reading;
      reading = null;
      if (!out) throw new Error('No tile is waiting to be read.');
      return out;
    },
    velm_raster_end() {
      log.push(['end']);
    },
  };
}

function gradient(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      rgba.set([x * 11 & 255, y * 7 & 255, (x * y) & 255, 255], (y * width + x) * 4);
    }
  }
  return rgba;
}

test('a PNG drawn in tiles is stitched back into exactly the picture, edges included', async () => {
  // 5 × 3 tiles of 4 px over a 17 × 10 picture: a short last column and a short last row.
  const width = 17;
  const height = 10;
  const picture = gradient(width, height);
  const mod = fakeRaster(picture, width, height, 4);
  const seen = [];
  const { blob, plan, missing } = await exportPng(mod, { scope: 'board', scale: 1, background: 'white' }, {
    win: fastWin,
    onProgress: (step) => seen.push(step.phase),
  });
  assert.equal(plan.tiles, 15);
  assert.equal(missing, 0);
  const decoded = await decode(blob);
  assert.equal(decoded.channels, 3, 'an opaque ground is written as RGB');
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, o = 0; i < picture.length; i += 4, o += 3) rgb.set(picture.subarray(i, i + 3), o);
  assert.deepEqual(decoded.pixels, rgb);
  assert.deepEqual(mod.log[0], ['plan', { scope: 'board', scale: 1, background: 'white' }]);
  assert.deepEqual(mod.log.at(-1), ['end'], 'the job is always ended');
  assert.ok(seen.includes('drawing') && seen.at(-1) === 'encoding');
});

test('a transparent PNG keeps its alpha', async () => {
  const picture = gradient(6, 5);
  for (let i = 3; i < picture.length; i += 4) picture[i] = i & 255;
  const mod = fakeRaster(picture, 6, 5, 4);
  const { blob } = await exportPng(mod, { background: 'transparent' }, { win: fastWin });
  const decoded = await decode(blob);
  assert.equal(decoded.channels, 4);
  assert.deepEqual(decoded.pixels, picture);
});

test('pictures are handed in right before their tile is drawn, again after a busy answer, and a missing one is counted', async () => {
  const picture = gradient(8, 4);
  const wanted = [
    { hash: 'aa', width: 40, height: 20, cover: false },
    { hash: 'bb', width: 10, height: 10, cover: true },
  ];
  const mod = fakeRaster(picture, 8, 4, 8, { busyOnce: true, pictures: wanted });
  const loadPicture = async (want) => (want.hash === 'aa'
    ? { width: 2, height: 1, rgba: new Uint8Array(8) }
    : null);
  const { missing } = await exportPng(mod, {}, { win: fastWin, loadPicture });
  assert.equal(missing, 1);
  const order = mod.log.map((entry) => entry[0]);
  assert.deepEqual(order, ['plan', 'pictures', 'put', 'render', 'put', 'render', 'read', 'end'],
    'put → render, and put again → render after busy, with nothing in between');
});

test('a failed tile ends the job and nothing half-written is handed over', async () => {
  const mod = fakeRaster(gradient(4, 4), 4, 4, 4);
  mod.velm_raster_render = () => 'This browser draws the board as Rgba16Float, which a PNG export cannot read back yet.';
  await assert.rejects(exportPng(mod, {}, { win: fastWin }), /Rgba16Float/);
  assert.deepEqual(mod.log.at(-1), ['end']);
});

test('a cancelled export stops before the next tile and still ends the job', async () => {
  const mod = fakeRaster(gradient(8, 8), 8, 8, 4);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(exportPng(mod, {}, { win: fastWin, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(mod.log.at(-1), ['end']);
});

test('the picture loader decodes once per size a tile needs, and again only when a tile needs more', async () => {
  let fetched = 0;
  let decoded = 0;
  const load = pictureLoader({
    fetchPicture: async () => {
      fetched += 1;
      return { fake: true };
    },
    decode: async (blob, target) => {
      decoded += 1;
      const [width, height] = target([1000, 500]);
      return { width, height, natural: [1000, 500], rgba: new Uint8Array(width * height * 4) };
    },
  });
  const first = await load({ hash: 'h', width: 100, height: 50, cover: false });
  assert.deepEqual([first.width, first.height], [100, 50]);
  const again = await load({ hash: 'h', width: 80, height: 40, cover: false });
  assert.equal(again, first, 'a smaller slot reuses the decode');
  const bigger = await load({ hash: 'h', width: 400, height: 200, cover: false });
  assert.deepEqual([bigger.width, bigger.height], [400, 200]);
  assert.equal(decoded, 2);
  assert.equal(fetched, 2);
});

/** A fake board module for SVG and PDF, as `vector.rs` answers. */
function fakeVector({ frames = 1, pictures = [], media = {}, busyWrites = 0 } = {}) {
  const log = [];
  let busy = busyWrites;
  return {
    log,
    velm_export_info(scope) {
      log.push(['info', scope]);
      return JSON.stringify({ ok: true, title: 'Engine bay', items: 12, selected: 0, frames, pictures, wide_text: false });
    },
    velm_export_put_image(hash, bytes) {
      log.push(['image', hash, bytes.length]);
      return media[hash] ?? '';
    },
    velm_export_put_pixels(hash, width, height, rgba) {
      log.push(['pixels', hash, width, height]);
      return rgba.length === width * height * 4;
    },
    velm_export_file(options) {
      log.push(['file', JSON.parse(options)]);
      if (busy > 0) {
        busy -= 1;
        return new Uint8Array(0);
      }
      return new TextEncoder().encode('%PDF-1.7 fake');
    },
    velm_export_error() {
      return busy >= 0 ? 'busy' : '';
    },
    velm_export_clear() {
      log.push(['clear']);
    },
  };
}

test('a PDF hands in its pictures — a WebP as pixels, since a PDF carries only JPEG and PNG — then writes', async () => {
  const mod = fakeVector({ pictures: ['jpg', 'webp', 'gone'], media: { jpg: 'image/jpeg', webp: 'image/webp' }, busyWrites: 1 });
  const blobs = { jpg: new Blob([new Uint8Array(10)]), webp: new Blob([new Uint8Array(20)]) };
  const decodedFor = [];
  const { blob, missing } = await exportVector(mod, { format: 'pdf', scope: 'selection', background: 'white', fonts: true }, {
    win: fastWin,
    getBlob: async (hash) => blobs[hash] ?? null,
    decodePixels: async (blob) => {
      decodedFor.push(blob.size);
      return { width: 2, height: 2, rgba: new Uint8Array(16) };
    },
  });
  assert.equal(missing, 1, 'the one that could not be fetched');
  assert.deepEqual(decodedFor, [20], 'only the WebP was decoded');
  assert.equal(blob.type, 'application/pdf');
  assert.equal(await blob.text(), '%PDF-1.7 fake');
  const files = mod.log.filter((entry) => entry[0] === 'file');
  assert.equal(files.length, 2, 'a busy write is tried again');
  assert.deepEqual(files[1][1], { format: 'pdf', scope: 'selection', background: 'white', fonts: true });
  assert.ok(mod.log.some((entry) => entry[0] === 'pixels' && entry[1] === 'webp'));
  assert.deepEqual(mod.log.at(-1), ['clear'], 'the pictures are always let go');
});

test('an SVG takes any picture file as it is', async () => {
  const mod = fakeVector({ pictures: ['webp'], media: { webp: 'image/webp' } });
  let decodes = 0;
  const { missing } = await exportVector(mod, { format: 'svg' }, {
    win: fastWin,
    getBlob: async () => new Blob([new Uint8Array(4)]),
    decodePixels: async () => {
      decodes += 1;
      return null;
    },
  });
  assert.equal(missing, 0);
  assert.equal(decodes, 0);
});

test('a PDF of something without frames is refused with the desktop’s reason, before any work', async () => {
  const mod = fakeVector({ frames: 0, pictures: ['a'] });
  await assert.rejects(exportVector(mod, { format: 'pdf' }, { win: fastWin }), (error) => error.message === PDF_NEEDS_FRAMES);
  assert.ok(!mod.log.some((entry) => entry[0] === 'image'));
});

test('CSV and backup come straight out of velm_export_file, with the right type', async () => {
  const mod = fakeVector();
  const csv = await exportData(mod, { format: 'csv', scope: 'board' }, { win: fastWin });
  assert.equal(csv.blob.type, 'text/csv;charset=utf-8');
  const backup = await exportData(mod, { format: 'velm' }, { win: fastWin });
  assert.equal(backup.blob.type, 'application/octet-stream');
  const refused = fakeVector();
  refused.velm_export_file = () => new Uint8Array(0);
  refused.velm_export_error = () => 'There is nothing on this board to export.';
  await assert.rejects(exportData(refused, { format: 'csv' }, { win: fastWin }), /nothing on this board/);
});

test('saving a file asks the host first, waits for its answer, and falls back to a download link', async () => {
  const clicked = [];
  const doc = {
    body: { append() {} },
    createElement: () => ({ style: {}, click() { clicked.push(this.download); }, remove() {} }),
  };
  const revoked = [];
  const win = Object.assign(new EventTarget(), {
    CustomEvent,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: (url) => revoked.push(url) },
    setTimeout: (fn) => fn(),
  });
  const blob = new Blob(['x'], { type: 'text/csv' });
  assert.equal(await saveFile({ win, doc, blob, name: 'Board.csv' }), 'handed', 'a browser never says it was kept');
  assert.deepEqual(clicked, ['Board.csv']);
  assert.deepEqual(revoked, ['blob:x']);

  // A host that saves files itself: `viewer.js` takes the event and says, later, whether it did.
  let detail = null;
  let answer = () => Promise.resolve(true);
  const host = (event) => {
    detail = event.detail;
    event.preventDefault();
    event.detail.saving = answer();
  };
  win.addEventListener('velm:save-file', host);
  assert.equal(await saveFile({ win, doc, blob, name: 'Board.csv' }), 'saved');
  assert.equal(detail.name, 'Board.csv');
  assert.equal(detail.type, 'text/csv');
  assert.equal(detail.blob, blob);
  answer = () => Promise.resolve(false);
  assert.equal(await saveFile({ win, doc, blob, name: 'Board.csv' }), 'cancelled', 'the person closed the save panel');
  answer = () => Promise.reject(new Error('Permission denied (os error 13)'));
  await assert.rejects(saveFile({ win, doc, blob, name: 'Board.csv' }), /^Error: Permission denied \(os error 13\)$/);
  answer = () => Promise.reject('the disk is full');
  await assert.rejects(saveFile({ win, doc, blob, name: 'Board.csv' }), { message: 'the disk is full' });
  answer = () => Promise.reject(undefined);
  await assert.rejects(saveFile({ win, doc, blob, name: 'Board.csv' }), { message: '' }, 'a failure with no reason');
  win.removeEventListener('velm:save-file', host);
  win.addEventListener('velm:save-file', (event) => event.preventDefault());
  assert.equal(await saveFile({ win, doc, blob, name: 'Board.csv' }), 'handed', 'a host that promises nothing has confirmed nothing');
  assert.equal(clicked.length, 1, 'no download when the host took it');
});

test('"Exported" is said only of a saved file; a cancel says nothing; a failure says why', () => {
  assert.equal(outcomeSentence('saved', 'png', 'Board.png'), 'Exported Board.png.');
  assert.equal(outcomeSentence('saved', 'velm', 'Board.velm'), 'Backed up to Board.velm.');
  assert.equal(
    outcomeSentence('saved', 'svg', 'Board.svg', 2),
    'Exported Board.svg. 2 pictures could not be loaded, so placeholders stand in for them.',
  );
  assert.equal(outcomeSentence('cancelled', 'png', 'Board.png'), '');
  assert.equal(outcomeSentence('cancelled', 'png', 'Board.png', 3), '', 'nothing was saved, so nothing is in it');
  assert.equal(outcomeSentence('handed', 'pdf', 'Board.pdf'), '', 'a download is the browser’s to report');
  assert.equal(
    outcomeSentence('handed', 'pdf', 'Board.pdf', 1),
    '1 picture could not be loaded, so a placeholder stands in for it in Board.pdf.',
  );
  for (const outcome of ['handed', 'cancelled', 'download', 'host', undefined]) {
    assert.doesNotMatch(outcomeSentence(outcome, 'png', 'Board.png', 1), /Exported|Backed up/, String(outcome));
  }

  assert.equal(failedSentence('Board.png', new Error('Permission denied (os error 13)')), 'Could not save Board.png: Permission denied (os error 13).');
  assert.equal(failedSentence('Board.png', new Error('The disk is full.')), 'Could not save Board.png: The disk is full.');
  assert.equal(failedSentence('Board.png', new Error('')), 'Could not save Board.png.');
  assert.equal(failedSentence('Board.png', null), 'Could not save Board.png.');
  assert.equal(failedSentence('Board.png', 'two\n  lines '), 'Could not save Board.png: two lines.');
  const long = failedSentence('Board.png', new Error('x'.repeat(1000)));
  assert.ok(long.length < 340 && long.endsWith('…'), long);
});

test('a message line written by say carries its tone, and a plain message clears it', () => {
  const line = { hidden: true, textContent: '', dataset: {} };
  const doc = { getElementById: (id) => (id === 'velm-status' ? line : null) };
  say(doc, 'Could not save Board.png.', 'error');
  assert.equal(line.dataset.velmTone, 'error');
  assert.equal(line.textContent, 'Could not save Board.png.');
  assert.equal(line.hidden, false);
  say(doc, 'Exported Board.png.');
  assert.equal(line.dataset.velmTone, undefined);
  assert.equal(line.textContent, 'Exported Board.png.');
});

test('the API base is viewer.js’s when it gives one, else the blob base’s, else none', () => {
  const page = 'http://127.0.0.1:7878/index.html?board=b1';
  assert.equal(resolveApiBase({ apiBase: 'http://127.0.0.1:9000' }, page), 'http://127.0.0.1:9000/');
  assert.equal(resolveApiBase({ apiBase: 'http://127.0.0.1:9000/velm/?x=1#y' }, page), 'http://127.0.0.1:9000/velm/');
  assert.equal(resolveApiBase({ apiBase: '', blobBase: '/api/v1/blobs/' }, page), 'http://127.0.0.1:7878/');
  assert.equal(resolveApiBase({ apiBase: '', blobBase: './blobs/' }, 'http://127.0.0.1:5500/web/index.html'), null, 'the static board');
  assert.equal(resolveApiBase({ blobBase: 'http://127.0.0.1:9000/api/v1/blobs/' }, page), 'http://127.0.0.1:9000/');
  assert.equal(resolveApiBase({ apiBase: 'ftp://x' }, page), null);
});
