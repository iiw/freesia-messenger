// ZIP files for history exports with their files (js/archives.js): a
// writer of stored entries and a reader of stored and deflated ones, both
// with ZIP64 where a size, an offset or the number of entries needs it
// (APPNOTE.TXT 6.3). The writer builds a Blob from the files' own Blobs,
// so a large file is read from disk as the Blob is read, never held whole
// in memory. Names are UTF-8 (flag bit 11).
//
// writeZip([{name, data: Blob | Uint8Array, time}], {zip64}) -> Blob
// readZip(blob) -> {entries: [{name, method, crc, csize, usize, offset, flags}]}
// entryBlob(blob, entry) -> Blob of the entry's bytes, or null
// crcOf(blob) -> CRC-32 of a Blob

export class ZipError extends Error {
  constructor(message) { super(message); this.name = 'ZipError'; this.code = 'format'; }
}

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (ISO-HDLC) of bytes, going on from `crc`, the CRC of what came before. */
export function crc32(bytes, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const CHUNK = 4 * 1024 * 1024;

/** CRC-32 of a Blob, read in parts. */
export async function crcOf(blob) {
  let crc = 0;
  for (let at = 0; at < blob.size; at += CHUNK) {
    crc = crc32(new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer()), crc);
  }
  return crc;
}

const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

/** MS-DOS time and date of a time in ms, local time; before 1980 gives 1980-01-01. */
function dosTime(ms) {
  const d = new Date(Number.isFinite(ms) ? ms : 0);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 1980) return { time: 0, date: (1 << 5) | 1 };
  const year = Math.min(d.getFullYear(), 2107);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

class Writer {
  constructor(n) { this.b = new Uint8Array(n); this.v = new DataView(this.b.buffer); this.at = 0; }
  u16(x) { this.v.setUint16(this.at, x, true); this.at += 2; return this; }
  u32(x) { this.v.setUint32(this.at, x >>> 0, true); this.at += 4; return this; }
  u64(x) { this.v.setBigUint64(this.at, BigInt(x), true); this.at += 8; return this; }
  bytes(x) { this.b.set(x, this.at); this.at += x.length; return this; }
}

/**
 * A ZIP of stored entries, in the order given. `zip64` writes ZIP64
 * records for every entry and the end even when nothing needs them (for
 * tests). Throws ZipError for a name that is empty or too long.
 */
export async function writeZip(files, { zip64: always = false } = {}) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    if (!name.length || name.length > MAX16) throw new ZipError('a bad entry name');
    const data = f.data instanceof Blob ? f.data : new Blob([f.data]);
    const size = data.size;
    const crc = await crcOf(data);
    const { time, date } = dosTime(f.time);
    const big = always || size >= MAX32;
    const local = new Writer(30 + name.length + (big ? 20 : 0));
    local.u32(0x04034b50).u16(big ? 45 : 20).u16(0x0800).u16(0).u16(time).u16(date).u32(crc)
      .u32(big ? MAX32 : size).u32(big ? MAX32 : size).u16(name.length).u16(big ? 20 : 0).bytes(name);
    if (big) local.u16(0x0001).u16(16).u64(size).u64(size);
    central.push({ name, crc, time, date, size, offset });
    parts.push(local.b, data);
    offset += local.b.length + size;
  }
  const cdStart = offset;
  for (const e of central) {
    const bigSize = always || e.size >= MAX32;
    const bigOff = always || e.offset >= MAX32;
    const extra = (bigSize ? 16 : 0) + (bigOff ? 8 : 0);
    const w = new Writer(46 + e.name.length + (extra ? 4 + extra : 0));
    const ver = extra ? 45 : 20;
    w.u32(0x02014b50).u16(ver).u16(ver).u16(0x0800).u16(0).u16(e.time).u16(e.date).u32(e.crc)
      .u32(bigSize ? MAX32 : e.size).u32(bigSize ? MAX32 : e.size).u16(e.name.length).u16(extra ? 4 + extra : 0)
      .u16(0).u16(0).u16(0).u32(0).u32(bigOff ? MAX32 : e.offset).bytes(e.name);
    if (extra) {
      w.u16(0x0001).u16(extra);
      if (bigSize) w.u64(e.size).u64(e.size);
      if (bigOff) w.u64(e.offset);
    }
    parts.push(w.b);
    offset += w.b.length;
  }
  const cdSize = offset - cdStart;
  const n = central.length;
  if (always || n >= MAX16 || cdStart >= MAX32 || cdSize >= MAX32) {
    const z = new Writer(56 + 20);
    z.u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(n).u64(n).u64(cdSize).u64(cdStart);
    z.u32(0x07064b50).u32(0).u64(offset).u32(1);
    parts.push(z.b);
    const end = new Writer(22);
    end.u32(0x06054b50).u16(0).u16(0).u16(MAX16).u16(MAX16).u32(MAX32).u32(MAX32).u16(0);
    parts.push(end.b);
  } else {
    const end = new Writer(22);
    end.u32(0x06054b50).u16(0).u16(0).u16(n).u16(n).u32(cdSize).u32(cdStart).u16(0);
    parts.push(end.b);
  }
  return new Blob(parts, { type: 'application/zip' });
}

const bytesOf = async (blob, from, to) => new Uint8Array(await blob.slice(from, to).arrayBuffer());
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u64 = (v, at) => {
  const x = v.getBigUint64(at, true);
  if (x > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('a size too large');
  return Number(x);
};

/** The largest central directory read (bytes). */
const MAX_CENTRAL = 64 * 1024 * 1024;

/** Whether a Blob starts as a ZIP file does. */
export async function isZip(blob) {
  const b = await bytesOf(blob, 0, 4);
  return b.length === 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;
}

/** Reads the central directory of a ZIP. Throws ZipError for one it cannot read. */
export async function readZip(blob) {
  const size = blob.size;
  const tailFrom = Math.max(0, size - (22 + MAX16));
  const tail = await bytesOf(blob, tailFrom, size);
  const tv = view(tail);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === 0x06054b50 && i + 22 + tv.getUint16(i + 20, true) <= tail.length) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError('not a ZIP file');
  let count = tv.getUint16(eocd + 10, true);
  let cdSize = tv.getUint32(eocd + 12, true);
  let cdStart = tv.getUint32(eocd + 16, true);
  if (count === MAX16 || cdSize === MAX32 || cdStart === MAX32) {
    const loc = eocd - 20;
    if (loc < 0 || tv.getUint32(loc, true) !== 0x07064b50) throw new ZipError('a damaged ZIP64 end');
    const at = u64(tv, loc + 8);
    const z = await bytesOf(blob, at, at + 56);
    const zv = view(z);
    if (z.length < 56 || zv.getUint32(0, true) !== 0x06064b50) throw new ZipError('a damaged ZIP64 end');
    count = u64(zv, 32);
    cdSize = u64(zv, 40);
    cdStart = u64(zv, 48);
  }
  if (cdSize > MAX_CENTRAL || cdStart + cdSize > size) throw new ZipError('a damaged central directory');
  const cd = await bytesOf(blob, cdStart, cdStart + cdSize);
  const cv = view(cd);
  const dec = new TextDecoder();
  const entries = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || cv.getUint32(p, true) !== 0x02014b50) throw new ZipError('a damaged central directory');
    const flags = cv.getUint16(p + 8, true);
    const method = cv.getUint16(p + 10, true);
    const crc = cv.getUint32(p + 16, true);
    let csize = cv.getUint32(p + 20, true);
    let usize = cv.getUint32(p + 24, true);
    const nameLen = cv.getUint16(p + 28, true);
    const extraLen = cv.getUint16(p + 30, true);
    const commentLen = cv.getUint16(p + 32, true);
    let offset = cv.getUint32(p + 42, true);
    const end = p + 46 + nameLen + extraLen + commentLen;
    if (end > cd.length) throw new ZipError('a damaged central directory');
    const name = dec.decode(cd.subarray(p + 46, p + 46 + nameLen));
    // the ZIP64 extra holds, in this order, the fields set to all ones
    for (let x = p + 46 + nameLen; x + 4 <= p + 46 + nameLen + extraLen;) {
      const id = cv.getUint16(x, true);
      const len = cv.getUint16(x + 2, true);
      if (id === 0x0001) {
        let q = x + 4;
        const take = () => { if (q + 8 > x + 4 + len) throw new ZipError('a damaged ZIP64 field'); const v = u64(cv, q); q += 8; return v; };
        if (usize === MAX32) usize = take();
        if (csize === MAX32) csize = take();
        if (offset === MAX32) offset = take();
      }
      x += 4 + len;
    }
    entries.push({ name, method, crc, csize, usize, offset, flags });
    p = end;
  }
  return { entries };
}

/**
 * The bytes of an entry as a Blob: stored entries are a slice of the
 * file, deflated ones are inflated. Null for an encrypted entry, another
 * method or a damaged local header. The CRC is not checked here (crcOf).
 */
export async function entryBlob(blob, e) {
  if (e.flags & 1) return null;
  const h = await bytesOf(blob, e.offset, e.offset + 30);
  const hv = view(h);
  if (h.length < 30 || hv.getUint32(0, true) !== 0x04034b50) return null;
  const start = e.offset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
  if (start + e.csize > blob.size) return null;
  const data = blob.slice(start, start + e.csize);
  if (e.method === 0) return e.csize === e.usize ? data : null;
  if (e.method === 8 && typeof DecompressionStream === 'function') {
    // stops as soon as the output passes the size the entry declares: a
    // small entry may inflate to gigabytes
    let seen = 0;
    const capped = new TransformStream({
      transform(chunk, ctl) {
        seen += chunk.length;
        if (seen > e.usize) throw new ZipError('an entry larger than it says');
        ctl.enqueue(chunk);
      },
    });
    try {
      const out = await new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw')).pipeThrough(capped)).blob();
      return out.size === e.usize ? out : null;
    } catch {
      return null;
    }
  }
  return null;
}
