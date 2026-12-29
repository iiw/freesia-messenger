// Files (draft section "Files" and the file rules of "Client
// Requirements"): parts of 1,000,000 bytes, the streaming hash, the files
// box and its placeholder, the skip list, receiving and verification.
//
// File contents never pass through IndexedDB. They live in a FileStore,
// an interface the UI backs with OPFS; MemoryFileStore serves Node tests:
//
//   write(key, offset, bytes)      write bytes at an offset (the file grows)
//   read(key, offset, length)      -> Uint8Array (shorter at the end)
//   size(key)                      -> number, or -1 if there is no such file
//   delete(key)
//   import(key, source)            copy a Uint8Array, Blob or File into the store
//   keys()                         -> [key] (for cleaning up)
//
// Keys used here: 'out/<file id>' for a file being sent (copied to its final
// key if there is room, and deleted once the file message is queued), and
// 'file/<copy>' for a file downloaded or sent, <copy> being '<file id>.<hash>'
// (copyId()). The hash is part of it because anyone in the chat can write a
// message with the file id of another one: without it, that message's file
// would take the place of the first one's on this device. Such a message can
// still name the same id and hash and lie about the rest (its size, its
// parts): a copy that is whole is never deleted on the word of one message.
// _download() keeps what has the right hash, and _freeSpace() asks every
// message that names the file.
//
// A download that loses its connection keeps the parts it has: the file
// under 'file/<copy>' and, in the transfers store under 'down/<copy>', the
// parts written, the files box position reached and the message. The
// next download of the same message goes on from there (plan 5.8).

import { seal, open, random, FileHash } from './crypto.js';
import { b64u, unb64u, concat, bytesEqual } from './json.js';
import { isShown, validFileMessage, pick, FILE_ORDER, cutChars, MAX_FILE_NAME, MAX_MIME } from './messages.js';
import { ChatError, isContinued } from './chats.js';
import { LOST_JUMP, TRANSIENT } from './box.js';
import { RetryTimer } from './wire.js';

export const PART_SIZE = 1000000;

/** What names this device's copy of a message's file: its id and its hash. */
const copyId = (f) => f.file + '.' + f.hash;

/** The store key of this device's copy of a message's file. */
export const fileKey = (f) => 'file/' + copyId(f);

/**
 * The store key under which this device has a file of the right size, or
 * null. Clients before version 104 named a copy after the file id alone.
 */
export async function haveFile(store, f) {
  for (const key of [fileKey(f), 'file/' + f.file]) if (await store.size(key) === f.size) return key;
  return null;
}
const FILES_GET_LIMIT = 4;
// How many records of others may lie between the parts of a file being sent.
// Their numbers go into the file message, which is at most 1 MiB long. The
// server chooses the numbers: without a limit, two parts far apart would
// make a list larger than the memory.
const MAX_SKIP = 100000;
// An answer that took longer than this came over a slow link. A lost
// connection loses the whole answer, so there the next one asks for one part.
const SLOW_ANSWER = 2000; // ms

/** Whether more than MAX_SKIP records of others lie between the parts of an upload. */
function tooFarApart(parts) {
  let first = Infinity;
  let last = 0;
  for (const { seq } of parts) {
    first = Math.min(first, seq);
    last = Math.max(last, seq);
  }
  return last - first - parts.length >= MAX_SKIP;
}

export class MemoryFileStore {
  constructor() { this.files = new Map(); }
  async write(key, offset, bytes) {
    const cur = this.files.get(key) || new Uint8Array(0);
    const end = offset + bytes.length;
    let buf = cur;
    if (end > cur.length) { buf = new Uint8Array(end); buf.set(cur); }
    buf.set(bytes, offset);
    this.files.set(key, buf);
  }
  async read(key, offset, length) {
    const f = this.files.get(key);
    if (!f) throw new Error('no such file');
    return f.slice(offset, Math.min(f.length, offset + length));
  }
  async size(key) { return this.files.has(key) ? this.files.get(key).length : -1; }
  async delete(key) { this.files.delete(key); }
  async import(key, source) {
    if (source instanceof Uint8Array) { this.files.set(key, source.slice()); return; }
    if (source && typeof source.arrayBuffer === 'function') {
      this.files.set(key, new Uint8Array(await source.arrayBuffer()));
      return;
    }
    throw new Error('unsupported source');
  }
  async keys() { return [...this.files.keys()]; }
  /** The file as a Blob, to read without holding it whole (a ZIP of an export); null if there is none. */
  async blob(key) { return this.files.has(key) ? new Blob([this.files.get(key)]) : null; }
}

function uint32(n) { return Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255); }

/** The plaintext of a file part: file_id || uint32(number) || data. */
export function filePart(fileId, number, data) { return concat(fileId, uint32(number), data); }

/** Parses a files-box plaintext; null for a placeholder or anything ignored. */
export function parseFilePart(pt) {
  if (!pt || pt.length < 21) return null;
  const data = pt.subarray(20);
  if (data.length > PART_SIZE) return null;
  const number = ((pt[16] << 24) | (pt[17] << 16) | (pt[18] << 8) | pt[19]) >>> 0;
  return { fileId: pt.subarray(0, 16), number, data };
}

/** Number of parts of a file of `size` bytes. */
function partCount(size) { return Math.ceil(size / PART_SIZE); }

// ---- file names --------------------------------------------------------

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\..*)?$/i;

/**
 * Reduces a received file name to a plain name that file systems accept
 * (draft "Client Requirements"): no control characters, no bidirectional
 * formatting characters, no path separators or ':', not '.' or '..', no
 * reserved device name, no leading dot (a hidden file, and other programs
 * run or obey some files of such names), no trailing dot or space. At most
 * 255 UTF-8 bytes (or `max`), keeping the extension when it can.
 */
export function safeFileName(name, fallback = 'file', max = 255) {
  let s = String(name ?? '');
  s = s.replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
  s = s.replace(/[؜‎‏‪-‮⁦-⁩]/g, '');
  s = s.replace(/[​-‍⁠﻿]/g, '');
  s = s.replace(/[/\\:*?"<>|]/g, '_');
  s = s.trim();
  s = s.replace(/[. ]+$/, '');
  if (s === '' || s === '.' || s === '..' || /^\.+$/.test(s)) s = fallback;
  s = s.replace(/^\./, '_');
  if (RESERVED.test(s)) s = '_' + s;
  const enc = new TextEncoder();
  if (enc.encode(s).length > max) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
    let base = ext ? s.slice(0, dot) : s;
    while (enc.encode(base + ext).length > max) base = [...base].slice(0, -1).join('');
    // the cut may end on a dot or a space (review 18)
    s = (base + ext).replace(/[. ]+$/, '') || fallback;
  }
  return s;
}

/**
 * Tells images, videos and audio from the file's first bytes, not from `mime`.
 * Returns 'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4',
 * 'video/webm', 'image/heic', 'audio/mpeg', 'audio/x-m4a', 'audio/aac',
 * 'audio/ogg', 'audio/flac', 'audio/wav' or null. SVG and HTML are never
 * reported.
 */
export function sniffMedia(head) {
  const b = head;
  const at = (o, s) => s.split('').every((c, i) => b[o + i] === c.charCodeAt(0));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) return 'image/png';
  if (b.length >= 6 && (at(0, 'GIF87a') || at(0, 'GIF89a'))) return 'image/gif';
  if (b.length >= 12 && at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (b.length >= 12 && at(4, 'ftyp')) {
    const brand = String.fromCharCode(...b.subarray(8, 12));
    if (/^(heic|heix|mif1|msf1)$/.test(brand)) return 'image/heic';
    // not audio/mp4: Chrome on Android shares an .m4a only under this name
    return /^M4[AB] $/.test(brand) ? 'audio/x-m4a' : 'video/mp4';
  }
  if (b.length >= 12 && at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav';
  if (b.length >= 4 && at(0, 'OggS')) return 'audio/ogg';
  if (b.length >= 4 && at(0, 'fLaC')) return 'audio/flac';
  if (b.length >= 3 && at(0, 'ID3')) return 'audio/mpeg';
  // no header: the file starts with a frame of MPEG layer III or of AAC
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe6) === 0xe2) return 'audio/mpeg';
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/aac';
  return null;
}

// ---- sending and receiving -------------------------------------------

/** Bytes of the parts a download has written, by part number. */
const bytesOf = (lens) => [...lens.values()].reduce((a, b) => a + b, 0);

export class Files {
  /** ctx: {boxes, db, fileStore, emit, clock, account, chats} */
  constructor(ctx) {
    this.ctx = ctx;
    this.running = new Map(); // fileId -> promise
    this.importing = new Set(); // 'out/' keys being copied into the store now
    this.tidied = false;
    this.downloads = new Map(); // store key -> {chatId, seq, promise}: downloads running now
    this.live = new Map(); // copyId -> {done, total} parts of a download running now
    this.freeing = new Map(); // chat id -> the promise of freeSpace freeing it now
    this.deleted = new Map(); // chat id -> {gen, head}: what deleteOnServer deleted last
    this.retry = new RetryTimer(ctx.clock, () => this.resume());
  }

  get db() { return this.ctx.db; }
  get store() { return this.ctx.fileStore; }

  /**
   * Sends a file (draft "Sending a File"): copies it into the file store,
   * uploads its parts to the files box and then queues the file message. `data` is a Uint8Array, Blob or File.
   * Returns {fileId}; progress comes as 'transfer' events.
   */
  async send(chatId, { data, name, mime = '', thumb } = {}) {
    const rt = this.ctx.chats.get(chatId);
    this.ctx.chats.writable(rt);
    if (thumb && thumb.length > 32768) throw new ChatError('thumb', 'the preview is larger than 32768 bytes');
    const fileId = b64u(random(16));
    const key = 'out/' + fileId;
    this.importing.add(key);
    const t = {
      fileId, chatId, dir: 'up', name: cutChars(name ?? (data && data.name) ?? 'file', MAX_FILE_NAME), mime: cutChars(mime || (data && data.type) || '', MAX_MIME),
      size: 0, key, parts: [], gen: null, hash: null, state: 'uploading', thumb: thumb ? b64u(thumb) : undefined,
      created: this.ctx.clock.now(),
    };
    try {
      await this.store.import(key, data);
      t.size = await this.store.size(key);
      await this.db.transferPut(t);
    } catch (e) {
      await this.store.delete(key).catch(() => {}); // nothing would send it
      throw e;
    } finally {
      this.importing.delete(key);
    }
    this._run(t);
    return { fileId };
  }

  /**
   * Resumes unfinished uploads (after a restart or reconnection). What
   * belongs to a chat that is gone or deleted is dropped, a file being sent
   * and the parts an interrupted download kept: its files box is gone too,
   * so neither can ever go on.
   */
  async resume() {
    this.retry.cancel();
    if (!this.tidied) {
      this.tidied = true;
      await this._tidy().catch(() => {}); // only space: the next start tries again
    }
    for (const t of await this.db.transferAll()) {
      if (t.dir === 'up' && this._gone(t.chatId)) await this._dropUpload(t);
      else if (t.dir === 'up' && (t.state === 'uploading' || t.state === 'waiting')) {
        // read again: one that ended since the list was read must not come
        // back, or the file would be sent twice
        const now = await this.db.transferGet(t.fileId);
        if (!now || this.running.has(t.fileId)) continue;
        now.state = 'uploading';
        await this.db.transferPut(now);
        this._run(now);
      } else if (t.dir === 'down') {
        const copy = t.fileId.slice('down/'.length);
        if (this._gone(t.chatId) && !this.live.has(copy)) await this._dropPartial(copy);
      }
    }
  }

  /**
   * Whether a chat does not exist any more. While the app still reads the
   * chats from storage (a connection may open before that ends) none does.
   */
  _gone(chatId) {
    const { chats } = this.ctx;
    const rt = chats.rt.get(chatId);
    return chats.loaded && (!rt || rt.rec.state === 'deleted');
  }

  /** The chat is gone: the files being sent to it leave the device. One under way stops at its next step. */
  async dropUploads(chatId) {
    for (const t of await this.db.transferAll()) if (t.dir === 'up' && t.chatId === chatId) await this._dropUpload(t);
  }

  /** Drops an upload and its copy; in this order, so that _tidy() finds a copy left behind. */
  async _dropUpload(t) {
    await this.db.transferDel(t.fileId);
    await this.store.delete(t.key);
    // the copy under its final name, made just before the message is queued
    if (t.hash) await this.store.delete(fileKey({ file: t.fileId, hash: t.hash }));
  }

  /**
   * Deletes the copy of a file whose queued message is dropped, unless a
   * stored message has the file: the answer to its put may have been lost.
   */
  async dropUnsent(chatId, fileId) {
    if ((await this.db.msgKeysByFile(fileId)).some(([c]) => c === chatId)) return;
    for (const key of await this.store.keys()) if (key.startsWith('file/' + fileId + '.')) await this.store.delete(key);
  }

  /** Deletes the copies of sent files that a stopped app left behind: no transfer needs them. */
  async _tidy() {
    // in this order: a file being sent now is in `importing` or has its transfer
    const keys = (await this.store.keys()).filter((k) => k.startsWith('out/') && !this.importing.has(k));
    const needed = new Set((await this.db.transferAll()).map((t) => t.key));
    for (const key of keys) if (!needed.has(key)) await this.store.delete(key);
  }

  /** Resolves when an upload has finished (or failed). */
  async uploaded(fileId) {
    while (this.running.has(fileId)) await this.running.get(fileId);
    const t = await this.db.transferGet(fileId);
    return t ? t.state : 'done';
  }

  _run(t) {
    if (this.running.has(t.fileId)) return;
    const p = this._upload(t).catch((e) => {
      if (this._gone(t.chatId)) return;
      this.ctx.emit('error', { code: 'upload', fileId: t.fileId, message: String(e && e.message || e) });
      this.retry.arm(); // this device failed (a full disk), not the server
    }).then(() => (this._gone(t.chatId) ? this._dropUpload(t) : undefined))
      .catch(() => {}) // the next start tries again (resume)
      .finally(() => this.running.delete(t.fileId));
    this.running.set(t.fileId, p);
  }

  async _hash(key, size) {
    const h = new FileHash();
    for (let off = 0; off < size; off += PART_SIZE) h.update(await this.store.read(key, off, PART_SIZE));
    return h.final();
  }

  async _upload(t) {
    const chats = this.ctx.chats;
    const rt = chats.get(t.chatId);
    const rec = rt.rec;
    const fileIdBytes = unb64u(t.fileId, 16);
    // the browser may have cleared the copy: what was not sent is gone
    if (t.parts.length < partCount(t.size) && await this.store.size(t.key) < 0) { await this._fail(t, 'nofile'); return; }
    if (!t.hash) {
      t.hash = b64u(await this._hash(t.key, t.size));
      await this.db.transferPut(t);
    }
    const n = partCount(t.size);
    const target = { keys: rt.filesKeys, server: rec.server };
    for (;;) {
      const ended = await this._endedNow(rt);
      if (this._gone(t.chatId)) return; // _run drops it
      if (rec.pending) return this._wait(t, '', true); // goes on once the chat is created
      if (ended) return this._end(t, ended);
      if (tooFarApart(t.parts)) return this._fail(t, 'numbering');
      if (this._dropDeleted(t)) await this.db.transferPut(t);
      const done = new Set(t.parts.map((p) => p.part));
      const next = [...Array(n).keys()].find((p) => !done.has(p));
      if (next === undefined) break;
      const data = await this.store.read(t.key, next * PART_SIZE, PART_SIZE);
      const record = seal(rt.filesKeys, filePart(fileIdBytes, next, data));
      const res = await this.ctx.boxes.put(target, record, { stale: () => !!this._ended(rt) });
      if (res.ok) {
        const lastSeq = t.parts.length ? t.parts[t.parts.length - 1].seq : null;
        if ((t.gen !== null && res.gen !== t.gen) || (lastSeq !== null && Math.abs(res.seq - lastSeq) > LOST_JUMP)) {
          // the files box was created again, or the server lost records: start again
          t.parts = [];
          t.gen = null;
          await this.db.transferPut(t);
          continue;
        }
        t.gen = res.gen;
        t.parts.push({ part: next, seq: res.seq });
        await this.db.transferPut(t);
        this.ctx.emit('transfer', { fileId: t.fileId, chatId: t.chatId, dir: 'up', done: t.parts.length, total: n });
        continue;
      }
      if (res.err === 'stale') continue;
      if (res.err === 'notfound') {
        if (await this._recreateFilesBox(rt)) continue;
        return this._wait(t, 'the files box of this chat is missing; the file will be sent later');
      }
      if (res.err === 'limit' || res.err === 'invite') return this._wait(t, res.err === 'limit' ? 'the server is out of space' : 'code not accepted');
      if (TRANSIENT.has(res.err)) return this._wait(t, 'the server cannot be reached', true);
      await this._fail(t, res.err);
      return;
    }
    // every part acknowledged: write the file message
    const seqs = t.parts.map((p) => p.seq).sort((a, b) => a - b);
    const first = seqs.length ? seqs[0] : 0;
    const last = seqs.length ? seqs[seqs.length - 1] : 0;
    const acked = new Set(seqs);
    const skip = [];
    for (let s = first + 1; s < last; s++) if (!acked.has(s)) skip.push(s);
    const body = { file: t.fileId, name: t.name, mime: t.mime, size: t.size, first, last, skip, hash: t.hash, thumb: t.thumb };
    // Keep the local copy under its final name. Without room for a second
    // copy the file is sent all the same; this device can download it.
    try {
      for (let off = 0; off < t.size; off += PART_SIZE) {
        await this.store.write(fileKey(body), off, await this.store.read(t.key, off, PART_SIZE));
      }
    } catch {
      await this.store.delete(fileKey(body)).catch(() => {});
    }
    const ended = await this._endedNow(rt); // since the last part
    if (this._gone(t.chatId)) return;
    if (ended) {
      await this.store.delete(fileKey(body)).catch(() => {});
      return this._end(t, ended);
    }
    // One write queues the message and drops the transfer: stopped before
    // it, the upload ends again after a restart; after it, the message goes.
    try {
      await chats.sendFileMessage(t.chatId, body);
    } catch (e) {
      if (e?.code !== 'toolarge') throw e;
      // it would be as large the next time
      await this.store.delete(fileKey(body)).catch(() => {});
      return this._fail(t, e.code);
    }
    await this.store.delete(t.key).catch(() => {}); // else _tidy() does it
    this.ctx.emit('transfer', { fileId: t.fileId, chatId: t.chatId, dir: 'up', done: n, total: n, finished: true });
  }

  /**
   * When a put to the files box answers notfound while the messages box
   * exists, the files box is created again by a participant whose account
   * server is the chat's server; in a group only by the owner.
   */
  async _recreateFilesBox(rt) {
    const rec = rt.rec;
    const acc = this.ctx.account;
    if (rec.state === 'deleted') return false;
    if (rec.server !== acc.server) return false;
    if (rec.kind === 'group' && !rec.owner) return false;
    // the messages box must still exist
    const probe = await this.ctx.boxes.get(rt.keys, rec.server, { after: 0, limit: 1 });
    if (probe.final.t !== 'end') return false;
    const res = await this.ctx.boxes.put({ keys: rt.filesKeys, server: rec.server }, seal(rt.filesKeys, new Uint8Array(0)),
      { invite: acc.invite, owner: rt.owner });
    return !!res.ok;
  }

  /** The parts of an upload that deleteOnServer deleted are sent again. */
  _dropDeleted(t) {
    const d = this.deleted.get(t.chatId);
    if (!d || d.gen !== t.gen) return false;
    const n = t.parts.length;
    t.parts = t.parts.filter((p) => p.seq > d.head);
    return t.parts.length < n;
  }

  /**
   * Why nothing more is sent to a chat that still exists, or null: the group
   * is continued by another one (as for a message, chats.js), or the user
   * left it or hid the chat, maybe on another device.
   */
  _ended(rt) {
    if (isContinued(rt.rec)) return 'continued';
    return this.ctx.chats.isLeft(rt) ? 'left' : null;
  }

  /** The same once the account box was read on this connection: what the user did elsewhere is in it. */
  async _endedNow(rt) {
    const { account } = this.ctx;
    // whatever comes of it: an account's server that is down holds no file for another one
    if (account?.box && !account.box.synced && !account.stopped) await this.ctx.boxes.sync(account.box).catch(() => {});
    return this._ended(rt);
  }

  /** Ends an upload that _ended() stops. */
  async _end(t, why) {
    if (why !== 'left') return this._fail(t, why);
    // the chat is off the list, where nobody could discard the file
    await this._dropUpload(t);
    this.ctx.emit('warning', { code: 'upload-left', fileId: t.fileId, chatId: t.chatId, name: t.name, message: 'a file was not sent: the user left the chat' });
  }

  async _wait(t, message, quiet) {
    // since this part was on its way: nothing to wait for
    const ended = this._ended(this.ctx.chats.get(t.chatId));
    if (ended) return this._end(t, ended);
    t.state = 'waiting';
    await this.db.transferPut(t);
    if (!quiet) this.ctx.emit('warning', { code: 'upload-waiting', fileId: t.fileId, chatId: t.chatId, message });
    this.retry.arm();
  }

  async _fail(t, code) {
    t.state = 'failed';
    t.error = code;
    await this.db.transferPut(t);
    this.ctx.emit('error', { code, fileId: t.fileId, chatId: t.chatId, message: 'the file could not be sent' });
  }

  /**
   * Downloads the file of a file message (draft "Receiving a File").
   * Returns {status: 'complete' | 'missing' | 'damaged', key, size}; on
   * 'complete' the file is in the store under `key`. The status is kept
   * in the message (`download`). A call for a file that is downloading
   * now waits for that download instead of starting a second one.
   * Throws ChatError with a transient code (`lost`, `unreachable`,
   * `refused`, `closed`) when the server could not be reached: nothing is
   * recorded then, and the download can simply run again.
   *
   * `auto` (automatic downloads, autodownload.js): returns null without
   * downloading when the message already has a status (`complete`,
   * `missing`, `damaged`, or `freed` by freeSpace), or when the file is not
   * on this device and larger than `room` bytes. While the chat's space is
   * being freed it waits for the end, so the freeing does not delete what
   * it downloads. `fetched` in the result says that the file was not there.
   */
  async download(chatId, seq, { auto = false, room = Infinity } = {}) {
    const rt = this.ctx.chats.get(chatId);
    const msg = await this.db.msgGet(chatId, seq);
    if (!msg || msg.type !== 'file' || !msg.file) throw new ChatError('nofile', 'no such file message');
    const f = validFileMessage(pick(msg.file, FILE_ORDER));
    if (!f) throw new ChatError('nofile', 'invalid file message');
    const key = fileKey(f);
    const cur = this.downloads.get(key);
    if (cur) {
      if (cur.chatId === chatId && cur.seq === seq) {
        const r = await cur.promise;
        // an automatic one passed the file over; the user asked for it
        return r === null && !auto ? this.download(chatId, seq) : r;
      }
      // the same file under another message: one writer at a time
      await cur.promise.catch(() => {});
      return this.download(chatId, seq, { auto, room });
    }
    // No await between this check and the entry below: freeSpace either
    // sees this download and waits for it, or this call sees `freeing`.
    const freeing = this.freeing.get(chatId);
    if (auto && msg.download) return null;
    if (freeing) {
      await freeing.catch(() => {});
      return this.download(chatId, seq, { auto, room });
    }
    const promise = this._downloadMessage(rt, seq, f, key, room);
    this.downloads.set(key, { chatId, seq, promise });
    try {
      return await promise;
    } finally {
      this.downloads.delete(key);
      this.live.delete(copyId(f));
    }
  }

  async _downloadMessage(rt, seq, f, key, room) {
    const chatId = rt.rec.id;
    const own = { partial: false };
    let result;
    try {
      result = await this._download(rt, seq, f, key, room, own);
    } catch (e) {
      // a lost connection keeps the parts for the next try; anything else
      // (a full device) leaves no partial file behind
      if (own.partial && !TRANSIENT.has(e?.code)) await this._dropPartial(copyId(f)).catch(() => {});
      throw e;
    }
    if (!result) return null;
    await this.db.transferDel('down/' + copyId(f));
    const done = result.status === 'complete' ? result.key || key : null;
    // read again: the message may have changed while the file downloaded
    const msg = await this.db.msgGet(chatId, seq);
    if (msg) {
      msg.download = { status: result.status, key: done };
      await this.db.msgPut(msg);
    }
    this.ctx.emit('transfer', { chatId, seq, fileId: f.file, hash: f.hash, dir: 'down', finished: true, status: result.status, key: done });
    return { ...result, key: done };
  }

  /** `own.partial` says from when on what lies under `key` is this download's. */
  async _download(rt, seq, f, key, room, own) {
    const fileIdBytes = unb64u(f.file, 16);
    const hashBytes = unb64u(f.hash, 32);
    const n = partCount(f.size);
    const tid = 'down/' + copyId(f);
    // the parts an interrupted download of this message left (versions before
    // 125 did not save which one it was)
    const saved = await this.db.transferGet(tid);
    const from = rt.rec.id + '/' + seq;
    const there = await this.store.size(key);
    const resumed = saved && there >= 0 && (saved.from ?? from) === from;
    if (!resumed) {
      // an existing complete copy (for example the sender's own) is checked and reused
      const have = await haveFile(this.store, f);
      if (have && await this._verify(have, f.size, hashBytes)) return { status: 'complete', size: f.size, key: have };
      // A whole copy of another size: no file of this message's size has the
      // same hash, so the message lies, and the copy belongs to another one.
      if (there >= 0 && there !== f.size && await this._verify(key, there, hashBytes)) return { status: 'damaged', size: f.size };
    }
    if (f.size > room) return null; // what an interrupted download left stays for the next one
    own.partial = true;
    if (!resumed) {
      if (saved) await this.db.transferDel(tid);
      await this.store.delete(key);
    }
    if (f.size === 0) {
      await this.store.write(key, 0, new Uint8Array(0));
      return { status: (await this._verify(key, 0, hashBytes)) ? 'complete' : 'damaged', size: 0 };
    }
    const skip = new Set(f.skip);
    const lens = new Map(resumed ? saved.lens : []);
    let after = resumed ? saved.after : f.first - 1;
    this.live.set(copyId(f), { done: lens.size, total: n });
    if (lens.size) this.ctx.emit('transfer', { chatId: rt.rec.id, fileId: f.file, hash: f.hash, dir: 'down', done: lens.size, total: n });
    let limit = 1;
    for (;;) {
      const asked = this.ctx.clock.now();
      const resp = await this.ctx.boxes.get(rt.filesKeys, rt.rec.server, { after, limit });
      limit = this.ctx.clock.now() - asked < SLOW_ANSWER ? FILES_GET_LIMIT : 1;
      const fin = resp.final;
      if (fin.t !== 'end') {
        // no connection is not a missing file
        if (TRANSIENT.has(fin.code)) throw new ChatError(fin.code, 'the server cannot be reached');
        break; // notfound: the files box was deleted
      }
      const recs = resp.recs.sort((a, b) => a.header.seq - b.header.seq);
      let past = false;
      for (const r of recs) {
        const s = r.header.seq;
        after = Math.max(after, s);
        if (s > f.last) { past = true; break; }
        if (skip.has(s)) continue;
        const part = parseFilePart(open(rt.filesKeys, r.record));
        if (!part || !bytesEqual(part.fileId, fileIdBytes) || part.number >= n || lens.has(part.number)) continue;
        try {
          await this.store.write(key, part.number * PART_SIZE, part.data);
        } catch (e) {
          // null when this part leaves a gap before it: that says nothing
          throw this._noRoom(e, part.number * PART_SIZE <= bytesOf(lens) ? bytesOf(lens) : null);
        }
        lens.set(part.number, part.data.length);
        this.live.set(copyId(f), { done: lens.size, total: n });
        this.ctx.emit('transfer', { chatId: rt.rec.id, fileId: f.file, hash: f.hash, dir: 'down', done: lens.size, total: n });
      }
      // the parts above are written: a lost connection goes on from here
      try {
        await this.db.transferPut({ fileId: tid, chatId: rt.rec.id, dir: 'down', after, lens: [...lens], total: n, from });
      } catch (e) {
        throw this._noRoom(e, bytesOf(lens));
      }
      if (past || !fin.more || after >= f.last || recs.length === 0) break;
    }
    if (lens.size < n) { await this.store.delete(key); return { status: 'missing' }; }
    let total = 0;
    for (let p = 0; p < n; p++) {
      const l = lens.get(p);
      if (p < n - 1 && l !== PART_SIZE) { await this.store.delete(key); return { status: 'damaged' }; }
      total += l;
    }
    if (total !== f.size || !(await this._verify(key, f.size, hashBytes))) {
      await this.store.delete(key);
      return { status: 'damaged' };
    }
    return { status: 'complete', size: f.size, fetched: true };
  }

  /**
   * Where the download of a file stands: {running: true, done, total} while
   * it runs, {running: false, done, total} for the parts an interrupted one
   * kept, null otherwise. `done` and `total` count parts. `f` is the
   * `file` of a message.
   */
  async downloadState(f) {
    const live = this.live.get(copyId(f));
    if (live) return { running: true, ...live };
    const saved = await this.db.transferGet('down/' + copyId(f));
    return saved ? { running: false, done: saved.lens.length, total: saved.total ?? null } : null;
  }

  /**
   * Tells autodownload.js about a write that failed: `written`, the bytes
   * of the file that did fit, and `shared`, whether another transfer ran at
   * that moment and may have taken the space for a while only.
   */
  _noRoom(e, written) {
    return Object.assign(e, { written, shared: this.downloads.size > 1 || this.running.size > 0 || this.importing.size > 0 });
  }

  /** Deletes the partial copy of a download and its saved progress. */
  async _dropPartial(copy) {
    await this.store.delete('file/' + copy);
    await this.db.transferDel('down/' + copy);
  }

  async _verify(key, size, hashBytes) {
    if (await this.store.size(key) !== size) return false;
    const h = await this._hash(key, size);
    return bytesEqual(h, hashBytes);
  }

  /**
   * Frees this device's space taken by the chat's files: deletes the local
   * copies of its downloaded and sent files that the server still holds,
   * so they can be downloaded again. A file no longer there stays: this
   * copy may be the only one. So does one that messages disagree about, or
   * that another chat names too: somebody repeated its id. Throws a transient code, with nothing
   * deleted, when the server cannot be asked. Resolves with the number of
   * files kept for that reason. The messages of the others are marked `freed`, so
   * automatic downloads leave them alone; only download() without `auto`
   * (the user's Download) brings one back. Waits for the chat's running
   * downloads first. `only`, a Set of store keys, frees those files alone
   * and asks no server: an archive holds them now.
   */
  async freeSpace(chatId, only = null, named = null) {
    this.ctx.chats.get(chatId);
    const running = this.freeing.get(chatId);
    if (running) return running;
    const promise = this._freeSpace(chatId, only, named);
    this.freeing.set(chatId, promise);
    try {
      return await promise;
    } finally {
      this.freeing.delete(chatId);
    }
  }

  /**
   * What a chat's files box holds, or null if it holds nothing: the seq
   * numbers {first, last} of its records and `since`, when the server
   * stored the first one.
   */
  async _onServer(rt) {
    const r = await this.ctx.boxes.ask(rt.filesKeys, rt.rec.server, { after: 0, limit: 1 });
    const f = r.final;
    if (f.t === 'err' && f.code === 'notfound') return null;
    if (f.t !== 'end') throw new ChatError(f.code || 'bad', 'the files on the server could not be checked');
    const head = r.recs[0]?.header;
    return head ? { first: head.seq, last: f.head, since: head.ts } : null;
  }

  /**
   * Whether the server still has the file of message `m`, given what
   * _onServer found. Records are only ever deleted from the first one up
   * (`del` with `upto`), so a file whose parts lie in between is whole.
   * Parts are stored before their message: a box whose first record is later
   * than the message was created again since, and its numbers mean other parts.
   * A jump between the file and the head means a server restored from a
   * backup, which may have lost the file: it counts as not there.
   */
  _stillHeld(held, m) {
    return !!held && m.file.first >= held.first && m.file.last <= held.last
      && held.last - m.file.last < LOST_JUMP && m.serverTs >= held.since;
  }

  async _freeSpace(chatId, only, named) {
    for (const d of [...this.downloads.values()]) {
      if (d.chatId === chatId) await d.promise.catch(() => {});
    }
    const isFile = (m) => m?.type === 'file' && !!m.file;
    const files = (await this.db.msgOfType(chatId, 'file')).filter(isFile);
    if (!files.length) return 0;
    // The question costs a download of up to one part: it is asked only
    // when there is a copy to delete.
    const here = new Set(); // file ids
    for (const m of files) if (!here.has(m.file.file) && await haveFile(this.store, m.file)) here.add(m.file.file);
    const held = only || !here.size ? null : await this._onServer(this.ctx.chats.get(chatId));
    const stay = new Set(only ? [] : files.filter((m) => here.has(m.file.file) && !this._stillHeld(held, m)).map((m) => m.file.file));
    for (const m of files) if ((await this._chatsOf(m.file.file, named)).some((id) => id !== chatId)) stay.add(m.file.file);
    const kept = new Set();
    for (const { seq } of files) {
      // read again: the message may have changed since the list was read
      const m = await this.db.msgGet(chatId, seq);
      if (!isFile(m)) continue;
      const have = await haveFile(this.store, m.file);
      if (only && !only.has(have)) continue;
      if (have && stay.has(m.file.file)) {
        kept.add(m.file.file);
        continue;
      }
      // else the copy of another message may lie under the same name
      if (!stay.has(m.file.file)) await this._dropPartial(copyId(m.file));
      if (have) await this.store.delete(have);
      else if (['missing', 'damaged'].includes(m.download?.status)) continue; // still so
      m.download = { status: 'freed', key: null };
      await this.db.msgPut(m);
    }
    return kept.size;
  }

  /** The ids of the chats in which a message names file `fileId`; `seen` (a Map) keeps the answers. */
  async _chatsOf(fileId, seen) {
    seen ||= new Map();
    if (!seen.has(fileId)) seen.set(fileId, [...new Set((await this.db.msgKeysByFile(fileId)).map(([c]) => c))]);
    return seen.get(fileId);
  }

  /**
   * Frees the space of every chat's downloaded files on this device
   * (Settings → Storage, plan 5.8 "Local copies"), as freeSpace does for
   * one chat. Chats deleted on the server are left alone: their files
   * cannot be downloaded again. Archives keep their files. A server that
   * cannot be reached does not hold up the chats of the others; it is
   * reported at the end. Resolves with the number of files kept because
   * the server no longer has them.
   */
  async freeAllSpace() {
    let kept = 0;
    const named = new Map(); // the chats of each file, asked once
    const failed = new Map(); // server -> error
    for (const rt of [...this.ctx.chats.rt.values()]) {
      const { id, server, state, pending } = rt.rec;
      if (state === 'deleted' || pending || failed.has(server)) continue;
      try {
        kept += await this.freeSpace(id, null, named);
      } catch (e) {
        if (!TRANSIENT.has(e.code)) throw e;
        failed.set(server, e);
      }
    }
    for (const e of failed.values()) throw e;
    return kept;
  }

  /**
   * Downloads every file of a chat that is not on this device: never
   * downloaded, or freed by freeSpace (the chat menu's "Download all
   * files"). Missing and damaged files are left alone. One at a time,
   * newest first; the first error stops it and is thrown (a full device,
   * no connection). Returns the number of files downloaded.
   */
  async downloadAll(chatId) {
    this.ctx.chats.get(chatId);
    const todo = (await this.db.msgOfType(chatId, 'file'))
      .filter((m) => m.type === 'file' && m.file && isShown(m) && (!m.download || m.download.status === 'freed'))
      .sort((a, b) => b.seq - a.seq);
    let n = 0;
    for (const m of todo) {
      if ((await this.download(chatId, m.seq))?.status === 'complete') n++;
    }
    return n;
  }

  /**
   * Deletes the chat's files on the server for every participant: the
   * records of its files box up to the head (draft "Files Box"). The box
   * and the file messages stay, but the files can no longer be downloaded.
   */
  async deleteOnServer(chatId) {
    const rt = this.ctx.chats.get(chatId);
    const resp = await this.ctx.boxes.get(rt.filesKeys, rt.rec.server, { after: 0, limit: 1 });
    let f = resp.final;
    if (f.t === 'end' && f.head) {
      // an upload under way loses the parts already there; noted first, so
      // that an answer lost or a restart cannot hide it
      this.deleted.set(chatId, { gen: f.gen, head: f.head });
      for (const t of await this.db.transferAll()) {
        if (t.chatId === chatId && t.dir === 'up' && !this.running.has(t.fileId) && this._dropDeleted(t)) await this.db.transferPut(t);
      }
      f = await this.ctx.boxes.del(rt.filesKeys, rt.rec.server, { upto: f.head, owner: rt.owner });
    }
    if (f.t === 'err' && f.code !== 'notfound') throw new ChatError(f.code, 'the files could not be deleted');
  }

  /** Files of a chat being uploaded, as pending message views; their message is queued after the last part. */
  async uploads(chatId) {
    return (await this.db.transferAll()).filter((t) => t.chatId === chatId && t.dir === 'up')
      .sort((a, b) => a.created - b.created)
      .map((t) => ({
        chatId, seq: null, id: t.fileId, from: null, ts: t.created, type: 'file', own: true, pending: true,
        failed: t.state === 'failed', waiting: t.state === 'waiting', shown: true, author: { status: 'own' },
        file: { file: t.fileId, name: t.name, mime: t.mime, size: t.size, thumb: t.thumb },
        upload: { done: t.parts.length, total: partCount(t.size) },
      }));
  }

  /** Drops a failed upload and its copy. */
  async discard(fileId) {
    const t = await this.db.transferGet(fileId);
    if (!t || this.running.has(fileId)) return;
    await this.store.delete(t.key);
    await this.db.transferDel(fileId);
  }

  close() { this.retry.close(); }
}


