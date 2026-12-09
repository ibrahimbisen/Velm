// PNG, written in the page: the encoder behind Export ▸ PNG image.
//
// The board is drawn by the GPU one tile at a time (`crates/vellum-web/src/download/raster.rs`)
// and read back as straight RGBA. This turns those rows into a file without ever holding the
// whole picture: rows go in a band at a time, are filtered, and stream through the browser's own
// zlib (`CompressionStream('deflate')`, which is RFC 1950 — exactly the framing PNG's IDAT wants).
// A 20-megapixel export therefore peaks at one band of rows plus the compressed output, not at
// 80 MB of pixels plus 80 MB of filtered copy.
//
// Pure: no DOM, nothing from the board. `web/tests/png.test.mjs` decodes what this writes with
// Node's own zlib and compares every pixel.
//
// # Filters
//
// Each row is written with whichever of PNG's five filters gives the smallest sum of absolute
// (signed) bytes — the heuristic libpng and the PNG specification recommend. A board is mostly
// flat colour with hard edges, where None, Sub and Up all win somewhere; one fixed filter costs
// 20-40% in file size on the boards this was measured against.
//
// # Without CompressionStream
//
// Every engine Velm supports has it (Safari 16.4, Chrome 80, Firefox 113). If one does not, the
// rows are written as *stored* deflate blocks — a valid, uncompressed PNG — rather than no file.

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** Compressed output is cut into IDAT chunks of at most this many bytes. */
const IDAT_LIMIT = 1 << 20;

/** A stored deflate block holds at most this many bytes. */
const STORED_LIMIT = 65535;

/** PNG's own ceiling on a dimension: a 31-bit unsigned integer. */
const MAX_DIMENSION = 0x7fffffff;

let crcTable = null;

function crcTableOnce() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

/**
 * CRC-32 as PNG computes it. `crc` is the running value *before* the final inversion, so a
 * chunk's type and data can be fed in separately: `crc32Final(crc32Update(crc32Update(START,
 * type), data))`.
 */
export const CRC_START = 0xffffffff;

export function crc32Update(crc, bytes) {
  const table = crcTableOnce();
  let c = crc;
  for (let i = 0; i < bytes.length; i += 1) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

export function crc32Final(crc) {
  return (crc ^ 0xffffffff) >>> 0;
}

/** CRC-32 of one buffer. */
export function crc32(bytes) {
  return crc32Final(crc32Update(CRC_START, bytes));
}

/** Adler-32, the checksum that ends a zlib stream. `state` is `[a, b]`, updated in place. */
export function adler32Update(state, bytes) {
  let [a, b] = state;
  // 5552 is the largest run for which `b` cannot overflow 2^32 before the modulo.
  for (let start = 0; start < bytes.length; start += 5552) {
    const end = Math.min(bytes.length, start + 5552);
    for (let i = start; i < end; i += 1) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  state[0] = a;
  state[1] = b;
  return state;
}

function u32(value) {
  return Uint8Array.of((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
}

const ASCII = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

/** One chunk: length, type, data, CRC — as the parts of a Blob, without copying `data`. */
function chunk(type, data) {
  const kind = ASCII(type);
  const crc = crc32Final(crc32Update(crc32Update(CRC_START, kind), data));
  return [u32(data.length), kind, data, u32(crc)];
}

/** Score a byte as a signed value: 0 is best, ±128 worst. */
const signed = (v) => (v < 128 ? v : 256 - v);

/**
 * Filter one row into `out` at `at` (a type byte, then the row), choosing the filter with the
 * smallest sum of absolute signed bytes. `prev` is the unfiltered row above, zeros for the first.
 * Answers the filter type used.
 */
export function filterRow(row, prev, bpp, out, at) {
  const n = row.length;
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  for (let i = 0; i < n; i += 1) {
    const x = row[i];
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    s0 += signed(x);
    s1 += signed((x - a) & 255);
    s2 += signed((x - b) & 255);
    s3 += signed((x - ((a + b) >> 1)) & 255);
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    s4 += signed((x - predictor) & 255);
  }
  let type = 0;
  let best = s0;
  if (s1 < best) { type = 1; best = s1; }
  if (s2 < best) { type = 2; best = s2; }
  if (s3 < best) { type = 3; best = s3; }
  if (s4 < best) { type = 4; best = s4; }

  out[at] = type;
  const o = at + 1;
  switch (type) {
    case 0:
      out.set(row, o);
      break;
    case 1:
      for (let i = 0; i < n; i += 1) out[o + i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 255;
      break;
    case 2:
      for (let i = 0; i < n; i += 1) out[o + i] = (row[i] - prev[i]) & 255;
      break;
    case 3:
      for (let i = 0; i < n; i += 1) {
        out[o + i] = (row[i] - (((i >= bpp ? row[i - bpp] : 0) + prev[i]) >> 1)) & 255;
      }
      break;
    default:
      for (let i = 0; i < n; i += 1) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        out[o + i] = (row[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
  }
  return type;
}

/**
 * Deflate's stored blocks inside a zlib wrapper, for an engine without `CompressionStream`.
 * Every block is written as not-final and `finish` closes the stream with an empty final one,
 * which is valid deflate and lets the rows stream without knowing which block is last.
 */
class StoredZlib {
  constructor() {
    this.parts = [Uint8Array.of(0x78, 0x01)];
    this.adler = [1, 0];
  }

  write(bytes) {
    adler32Update(this.adler, bytes);
    for (let start = 0; start < bytes.length; start += STORED_LIMIT) {
      const piece = bytes.subarray(start, Math.min(bytes.length, start + STORED_LIMIT));
      const len = piece.length;
      this.parts.push(Uint8Array.of(0, len & 255, len >>> 8, ~len & 255, (~len >>> 8) & 255));
      // Not copied: `PngWriter` makes a fresh buffer for every band and never writes to it
      // again once it is handed over.
      this.parts.push(piece);
    }
  }

  finish() {
    this.parts.push(Uint8Array.of(1, 0, 0, 0xff, 0xff));
    const [a, b] = this.adler;
    this.parts.push(u32(((b << 16) | a) >>> 0));
    return this.parts;
  }
}

/** Cut compressed parts into IDAT payloads of at most `IDAT_LIMIT` bytes. */
function idatPayloads(parts) {
  const payloads = [];
  let pending = [];
  let size = 0;
  const flush = () => {
    if (!size) return;
    const joined = new Uint8Array(size);
    let at = 0;
    for (const part of pending) {
      joined.set(part, at);
      at += part.length;
    }
    payloads.push(joined);
    pending = [];
    size = 0;
  };
  for (const part of parts) {
    let offset = 0;
    while (offset < part.length) {
      const take = Math.min(part.length - offset, IDAT_LIMIT - size);
      pending.push(part.subarray(offset, offset + take));
      size += take;
      offset += take;
      if (size === IDAT_LIMIT) flush();
    }
  }
  flush();
  return payloads;
}

/**
 * A PNG written a band of rows at a time.
 *
 *     const png = new PngWriter(width, height, { alpha: false });
 *     await png.addRows(rgbaBand);   // whole rows of straight RGBA, top to bottom
 *     const blob = await png.finish();
 *
 * Rows always arrive as RGBA; `alpha: false` writes them as RGB (colour type 2), a quarter
 * smaller, for a picture on an opaque ground. `compression: 'stored'` forces the fallback.
 */
export class PngWriter {
  constructor(width, height, { alpha = true, compression = 'auto' } = {}) {
    if (!Number.isInteger(width) || !Number.isInteger(height)
      || width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
      throw new RangeError(`A PNG cannot be ${width} × ${height} pixels.`);
    }
    this.width = width;
    this.height = height;
    this.alpha = Boolean(alpha);
    this.channels = this.alpha ? 4 : 3;
    this.stride = width * this.channels;
    this.rows = 0;
    this.prev = new Uint8Array(this.stride);
    this.current = new Uint8Array(this.stride);
    this.closed = false;
    const streaming = compression !== 'stored' && typeof CompressionStream === 'function';
    if (streaming) {
      const stream = new CompressionStream('deflate');
      this.writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      this.output = (async () => {
        const parts = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return parts;
          parts.push(value);
        }
      })();
      // Read errors surface from `finish`; a rejection nobody awaits yet is not unhandled.
      this.output.catch(() => {});
    } else {
      this.stored = new StoredZlib();
    }
  }

  /** Whether the browser's zlib is doing the compressing. */
  get compressed() {
    return Boolean(this.writer);
  }

  /** Append whole rows: `rgba` is `k × width × 4` bytes of straight RGBA. */
  async addRows(rgba) {
    if (this.closed) throw new Error('This PNG is already finished.');
    const inStride = this.width * 4;
    if (!(rgba instanceof Uint8Array) && !(rgba instanceof Uint8ClampedArray)) {
      throw new TypeError('Rows must be a Uint8Array of RGBA.');
    }
    if (rgba.length % inStride !== 0) {
      throw new RangeError(`${rgba.length} bytes is not a whole number of ${this.width}-pixel rows.`);
    }
    const count = rgba.length / inStride;
    if (this.rows + count > this.height) {
      throw new RangeError(`That is more than the ${this.height} rows this PNG has.`);
    }
    if (count === 0) return;
    const out = new Uint8Array(count * (this.stride + 1));
    for (let r = 0; r < count; r += 1) {
      const source = rgba.subarray(r * inStride, (r + 1) * inStride);
      let row = source;
      if (!this.alpha) {
        row = this.current;
        for (let x = 0, i = 0, o = 0; x < this.width; x += 1, i += 4, o += 3) {
          row[o] = source[i];
          row[o + 1] = source[i + 1];
          row[o + 2] = source[i + 2];
        }
      }
      filterRow(row, this.prev, this.channels, out, r * (this.stride + 1));
      // The row just written is the next one's "above". Copied, because `source` belongs to
      // the caller and `current` is reused.
      this.prev.set(row);
    }
    this.rows += count;
    if (this.writer) {
      await this.writer.ready;
      await this.writer.write(out);
    } else {
      this.stored.write(out);
    }
  }

  /** The finished file. Throws when fewer rows than `height` were added. */
  async finish() {
    if (this.closed) throw new Error('This PNG is already finished.');
    if (this.rows !== this.height) {
      throw new Error(`Only ${this.rows} of ${this.height} rows were written.`);
    }
    this.closed = true;
    let parts;
    if (this.writer) {
      await this.writer.close();
      parts = await this.output;
    } else {
      parts = this.stored.finish();
    }
    const header = new Uint8Array(13);
    header.set(u32(this.width), 0);
    header.set(u32(this.height), 4);
    header[8] = 8; // bit depth
    header[9] = this.alpha ? 6 : 2; // RGBA or RGB
    header[10] = 0; // deflate
    header[11] = 0; // adaptive filtering
    header[12] = 0; // no interlace
    const pieces = [SIGNATURE, ...chunk('IHDR', header)];
    for (const payload of idatPayloads(parts)) pieces.push(...chunk('IDAT', payload));
    pieces.push(...chunk('IEND', new Uint8Array(0)));
    return new Blob(pieces, { type: 'image/png' });
  }

  /** Give up: closes the compressor so its stream is not left open. Safe to call twice. */
  abort() {
    if (this.closed) return;
    this.closed = true;
    if (this.writer) this.writer.abort().catch(() => {});
  }
}

/** One whole picture at once. `rgba` is `width × height × 4` bytes of straight RGBA. */
export async function encodePng(width, height, rgba, options = {}) {
  const png = new PngWriter(width, height, options);
  await png.addRows(rgba);
  return png.finish();
}
