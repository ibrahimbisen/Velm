// A PNG decoder for the tests, written from the specification and independent of `png.js`:
// chunks and their CRCs, Node's own zlib for the inflate, and the five filters undone by hand.
// Not a test file itself (no `.test.` in the name); `png.test.mjs` and `export.test.mjs` use it.

import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

import { crc32 } from '../png.js';

/** Read a PNG back: chunks with their CRCs checked, then inflate and unfilter. */
export async function decode(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let at = 8;
  while (at < bytes.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    const crc = view.getUint32(at + 8 + length);
    assert.equal(crc, crc32(bytes.subarray(at + 4, at + 8 + length)), `CRC of ${type}`);
    chunks.push({ type, data });
    at += 12 + length;
  }
  assert.equal(at, bytes.length, 'no bytes after the last chunk');
  assert.equal(chunks[0].type, 'IHDR');
  assert.equal(chunks.at(-1).type, 'IEND');
  const ihdr = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset, 13);
  const width = ihdr.getUint32(0);
  const height = ihdr.getUint32(4);
  const depth = chunks[0].data[8];
  const colour = chunks[0].data[9];
  assert.equal(depth, 8);
  assert.ok(colour === 2 || colour === 6);
  const channels = colour === 6 ? 4 : 3;
  const idat = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => Buffer.from(c.data)));
  const raw = inflateSync(idat);
  const stride = width * channels;
  assert.equal(raw.length, height * (stride + 1), 'one filter byte and one row per line');
  const pixels = new Uint8Array(width * height * channels);
  const filters = [];
  for (let y = 0; y < height; y += 1) {
    const type = raw[y * (stride + 1)];
    filters.push(type);
    for (let i = 0; i < stride; i += 1) {
      const x = raw[y * (stride + 1) + 1 + i];
      const a = i >= channels ? pixels[y * stride + i - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + i] : 0;
      const c = i >= channels && y > 0 ? pixels[(y - 1) * stride + i - channels] : 0;
      let value;
      switch (type) {
        case 0: value = x; break;
        case 1: value = x + a; break;
        case 2: value = x + b; break;
        case 3: value = x + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: assert.fail(`filter type ${type}`);
      }
      pixels[y * stride + i] = value & 255;
    }
  }
  return { width, height, channels, pixels, filters, idats: chunks.filter((c) => c.type === 'IDAT').length };
}

