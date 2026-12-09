// `web/png.js` under `node --test`: every file it writes is decoded here with Node's own zlib,
// unfiltered by an independent implementation of the PNG specification, and compared pixel for
// pixel with what went in.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PngWriter, adler32Update, crc32, encodePng, filterRow } from '../png.js';
import { decode } from './decode-png.mjs';

/** A picture with flat areas, hard edges, gradients and noise, so every filter gets chosen. */
function picture(width, height, { seed = 7, alpha = true } = {}) {
  const rgba = new Uint8Array(width * height * 4);
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state & 255;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      if (y < height / 4) {
        rgba.set([245, 245, 246, 255], i); // the board's flat ground
      } else if (y < height / 2) {
        rgba.set([x * 7 & 255, y * 3 & 255, (x + y) & 255, 255], i); // gradients
      } else if (y < (3 * height) / 4) {
        rgba.set(x % 9 < 4 ? [26, 29, 31, 255] : [255, 214, 0, 255], i); // edges
      } else {
        rgba.set([random(), random(), random(), 255], i); // noise
      }
      if (alpha) rgba[i + 3] = (x * 13 + y * 5) & 255;
    }
  }
  return rgba;
}

const rgbOf = (rgba) => {
  const out = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, o = 0; i < rgba.length; i += 4, o += 3) out.set(rgba.subarray(i, i + 3), o);
  return out;
};

test('an RGBA picture comes back pixel for pixel', async () => {
  const rgba = picture(61, 40);
  const decoded = await decode(await encodePng(61, 40, rgba));
  assert.equal(decoded.width, 61);
  assert.equal(decoded.height, 40);
  assert.equal(decoded.channels, 4);
  assert.deepEqual(decoded.pixels, rgba);
});

test('an opaque picture is written as RGB, a quarter smaller, and still exact', async () => {
  const rgba = picture(50, 32, { alpha: false });
  const decoded = await decode(await encodePng(50, 32, rgba, { alpha: false }));
  assert.equal(decoded.channels, 3);
  assert.deepEqual(decoded.pixels, rgbOf(rgba));
});

test('rows can arrive in bands of any height — the tile stitcher hands over one tile row at a time', async () => {
  const width = 33;
  const height = 47;
  const rgba = picture(width, height);
  const png = new PngWriter(width, height);
  for (const band of [1, 16, 0, 20, 10]) {
    const start = png.rows;
    await png.addRows(rgba.subarray(start * width * 4, (start + band) * width * 4));
  }
  const decoded = await decode(await png.finish());
  assert.deepEqual(decoded.pixels, rgba);
});

test('the filter heuristic uses more than one filter on a mixed picture', async () => {
  const rgba = picture(64, 64);
  const decoded = await decode(await encodePng(64, 64, rgba));
  assert.ok(new Set(decoded.filters).size >= 2, `filters used: ${[...new Set(decoded.filters)]}`);
});

test('without CompressionStream the stored fallback is a valid PNG, exact, and crosses block boundaries', async () => {
  // 200 × 120 RGBA is 96,120 bytes of filtered rows: two stored blocks, the second partial.
  const rgba = picture(200, 120);
  const png = new PngWriter(200, 120, { compression: 'stored' });
  assert.equal(png.compressed, false);
  await png.addRows(rgba.subarray(0, 200 * 4 * 70));
  await png.addRows(rgba.subarray(200 * 4 * 70));
  const decoded = await decode(await png.finish());
  assert.deepEqual(decoded.pixels, rgba);
});

test('a large picture is cut into several IDAT chunks and still decodes', async () => {
  // Noise does not compress, so 700 × 700 RGBA is ~1.96 MB of IDAT: two or more chunks.
  const width = 700;
  const height = 700;
  const rgba = new Uint8Array(width * height * 4);
  let state = 1;
  for (let i = 0; i < rgba.length; i += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    rgba[i] = state >>> 24;
  }
  const decoded = await decode(await encodePng(width, height, rgba, { compression: 'stored' }));
  assert.ok(decoded.idats >= 2, `${decoded.idats} IDAT chunk(s)`);
  assert.deepEqual(decoded.pixels, rgba);
});

test('a flat board compresses to a small fraction of its pixels', async () => {
  const rgba = new Uint8Array(512 * 512 * 4).fill(245);
  const blob = await encodePng(512, 512, rgba, { alpha: false });
  assert.ok(blob.size < 4000, `${blob.size} bytes for a flat 512 × 512`);
  assert.equal(blob.type, 'image/png');
});

test('wrong sizes are refused rather than written as a broken file', async () => {
  assert.throws(() => new PngWriter(0, 10), RangeError);
  assert.throws(() => new PngWriter(10.5, 10), RangeError);
  const png = new PngWriter(4, 2);
  await assert.rejects(png.addRows(new Uint8Array(4 * 4 + 1)), RangeError);
  await assert.rejects(png.addRows(new Uint8Array(4 * 4 * 3)), RangeError);
  await png.addRows(new Uint8Array(4 * 4));
  await assert.rejects(png.finish(), /Only 1 of 2 rows/);
});

test('crc32 and adler32 match their published check values', () => {
  const text = Uint8Array.from('123456789', (c) => c.charCodeAt(0));
  assert.equal(crc32(text), 0xcbf43926);
  const [a, b] = adler32Update([1, 0], Uint8Array.from('Wikipedia', (c) => c.charCodeAt(0)));
  assert.equal(((b << 16) | a) >>> 0, 0x11e60398);
});

test('filterRow writes the type byte it reports', () => {
  const row = Uint8Array.of(10, 10, 10, 10, 20, 20, 20, 20);
  const prev = new Uint8Array(8);
  const out = new Uint8Array(9);
  const type = filterRow(row, prev, 4, out, 0);
  assert.equal(out[0], type);
  assert.equal(type, 1, 'Sub wins on a row that repeats its first pixel');
});
