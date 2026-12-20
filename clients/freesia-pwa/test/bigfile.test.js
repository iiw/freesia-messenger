// A file over 2 GB (plan section 8 "Files"), sent and received between
// two clients through the in-memory server without ever holding it: the
// file stores and the server's records are made on demand from a pattern
// that names each part, so a part written at a wrong offset, or under a
// wrong number, is caught. Offsets and part numbers above 2^31 are where
// 32-bit arithmetic would break.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, randomInvite } from './fake-server.js';
import { newClient, connect, waitFor, closeAllClients } from './helpers.js';
import { seal, open, FileHash } from '../js/crypto.js';
import { b64u } from '../js/json.js';
import { PART_SIZE, filePart, parseFilePart } from '../js/files.js';

afterEach(closeAllClients);

const SIZE = 2 ** 31 + 606105; // 2149 parts, the last one 89753 bytes
const PARTS = Math.ceil(SIZE / PART_SIZE);

// Every part is one template with its number and offset stamped into its
// first 12 bytes.
const TEMPLATE = new Uint8Array(PART_SIZE).map((_, i) => (i * 2654435761) >>> 24);
function partBytes(p) {
  const len = Math.min(PART_SIZE, SIZE - p * PART_SIZE);
  const b = TEMPLATE.slice(0, len);
  const off = p * PART_SIZE;
  const v = new DataView(b.buffer);
  v.setUint32(0, p);
  v.setUint32(4, Math.floor(off / 2 ** 32));
  v.setUint32(8, off >>> 0);
  return b;
}
/** The bytes of the big file from `offset`, `length` long (shorter at the end). */
function pattern(offset, length) {
  const end = Math.min(SIZE, offset + length);
  const out = new Uint8Array(Math.max(0, end - offset));
  for (let p = Math.floor(offset / PART_SIZE); p * PART_SIZE < end; p++) {
    const start = p * PART_SIZE;
    const part = partBytes(p);
    const from = Math.max(offset, start) - start;
    const to = Math.min(end, start + part.length) - start;
    out.set(part.subarray(from, to), start + from - offset);
  }
  return out;
}

/**
 * A FileStore (js/files.js) that keeps no bytes. A file imported from
 * {size} reads as the pattern; a written file checks every write against
 * the pattern at that offset, keeps the ranges written, and reads them
 * back as the pattern (anything else as zeros, as a sparse file would).
 */
class PatternStore {
  constructor() { this.files = new Map(); this.bad = []; }
  async import(key, source) {
    if (source?.pattern !== true) throw new Error('unsupported source');
    this.files.set(key, { size: source.size, ranges: [[0, source.size]] });
  }
  async write(key, offset, bytes) {
    const f = this.files.get(key) || { size: 0, ranges: [] };
    if (!Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).equals(Buffer.from(pattern(offset, bytes.length)))) {
      this.bad.push({ key, offset, length: bytes.length });
    }
    f.ranges.push([offset, offset + bytes.length]);
    f.size = Math.max(f.size, offset + bytes.length);
    this.files.set(key, f);
  }
  async read(key, offset, length) {
    const f = this.files.get(key);
    if (!f) throw new Error('no such file');
    const end = Math.min(f.size, offset + length);
    if (end <= offset) return new Uint8Array(0);
    const whole = f.ranges.some(([a, b]) => a <= offset && b >= end);
    return whole ? pattern(offset, end - offset) : new Uint8Array(end - offset);
  }
  async size(key) { return this.files.has(key) ? this.files.get(key).size : -1; }
  async delete(key) { this.files.delete(key); }
  async keys() { return [...this.files.keys()]; }
}

test('a file over 2 GB is sent and received part by part, never whole', { timeout: 600000 }, async () => {
  assert.ok(SIZE > 2 ** 31 && PARTS === 2149);
  // the hash of the whole file, as a reader of it would compute it
  const h = new FileHash();
  for (let p = 0; p < PARTS; p++) h.update(partBytes(p));
  const hash = b64u(h.final());

  const stores = { Alice: new PatternStore(), Bob: new PatternStore() };
  const invite = randomInvite();
  const srv = new FakeServer({ invites: [invite] });
  const people = {};
  for (const name of ['Alice', 'Bob']) {
    people[name] = await newClient(srv.WebSocket, { fileStore: stores[name] });
    await people[name].createAccount({ server: srv.url, invite, name });
  }
  const { Alice, Bob } = people;
  const chatId = await connect(Alice, Bob, 'Bob', 'Alice');
  const fk = Bob.chats.get(chatId).filesKeys;

  // The server keeps no part either: each stored record is checked, then
  // sealed again from the pattern whenever it is read.
  srv.log = { push() {} };
  const stored = [];
  const wrong = [];
  srv.hooks.beforeRequest = (conn, hdr, record) => {
    if (hdr.t !== 'put' || hdr.box !== fk.idText) return undefined;
    const part = parseFilePart(open(fk, record));
    if (!part) return undefined; // the placeholder
    const expected = partBytes(part.number);
    if (!Buffer.from(part.data).equals(Buffer.from(expected))) wrong.push(part.number);
    const fileId = part.fileId.slice();
    const number = part.number;
    srv._handle(conn, hdr, record);
    const r = srv.boxes.get(fk.idText).records.at(-1);
    stored.push(number);
    Object.defineProperty(r, 'bytes', { get: () => seal(fk, filePart(fileId, number, partBytes(number))) });
    return 'drop';
  };

  const { fileId } = await Bob.sendFile(chatId, { data: { pattern: true, size: SIZE }, name: 'big.iso', mime: '' });
  assert.equal(await Bob.files.uploaded(fileId), 'done');
  assert.deepEqual(wrong, [], 'parts sent with other bytes than the file has there');
  assert.equal(stored.length, PARTS);
  assert.ok(stored.every((n, i) => n === i), 'parts numbered 0 to 2148, in order');

  let msg;
  await waitFor(async () => (msg = (await Alice.messages(chatId)).find((m) => m.type === 'file' && !m.pending)), 30000, 'the file message');
  assert.equal(msg.file.size, SIZE);
  assert.equal(msg.file.hash, hash);
  assert.equal(msg.file.last - msg.file.first + 1, PARTS);
  assert.deepEqual(msg.file.skip, []);

  const r = await Alice.downloadFile(chatId, msg.seq);
  assert.equal(r.status, 'complete');
  assert.equal(await stores.Alice.size(r.key), SIZE);
  assert.deepEqual(stores.Alice.bad, [], 'parts written at the wrong offset');
  assert.deepEqual(stores.Bob.bad, [], 'the sender\'s own copy written at the wrong offset');
  // the parts at the end of the file, past 2^31
  const tail = await Alice.readFile(r.key, SIZE - 20, 20);
  assert.ok(Buffer.from(tail).equals(Buffer.from(pattern(SIZE - 20, 20))));
});
