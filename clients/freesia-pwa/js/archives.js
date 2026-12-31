// Archives (plan 3.8): a chat's history exported to a file, a file imported
// as a read-only archive, and an archive attached to a chat, shown above
// its first message. All of it stays on this device: nothing here is ever
// written to a box, and archives are not in the blob, so the user's other
// devices do not see them.
//
// The export file is shared with the console client, so a history
// exported by either opens in the other (docs/architecture.md, section 5.3,
// "History export file"): a JSON object
//
//   {"format": "freesia-history", "version": 1, "exported": ms, "title",
//    "kind": "direct" | "group", "deleted"?: true, "messages": [...]}
//
// with messages in `seq` order, each {seq, ts, server_ts, author, own?,
// confirmed? (groups), type, then by type: text | file {name, mime, size,
// path?} | title (invite, meta) | name (hello) | text with original {seq?,
// ts, author, own?, text | name, size} and fragment (quote) or on?
// (reaction) for answers, warning?}. A reader ignores members it does not
// know; every string in the file is untrusted and shown as text.
//
// With the files downloaded to this device the export is a ZIP (js/zip.js):
// `history.json` at its root and each file stored under the entry name in
// its message's `path`, `files/<seq>-<name>`. A reader takes a file only
// if `path` names an entry (the first of that name) whose size is the
// message's `size` and whose CRC-32 matches; `path` is only looked up in
// the ZIP, never used as a name on this device.
//
// Stores: `archives` keeps {id, title, kind, exported, imported, deleted,
// count, attachedTo, chat?} and `archiveMsgs` the messages, keyed by
// [archive, n] in the file's order; a file in the archive is in the file
// store under `archive/<id>/<n>`, its key in the message's `file.key`.
// `chat` names the deleted chat an archive was made from, and `answers` says
// that it was made by a version that knows replies, quotes and reactions
// (see _addAnswers).

import { b64u, isObject, isString } from './json.js';
import { random } from './crypto.js';
import { haveFile, safeFileName } from './files.js';
import { writeZip, readZip, entryBlob, crcOf, isZip } from './zip.js';
import { messagesOf } from './db.js';
import { ANSWER_TYPES, ANSWERABLE, counts } from './messages.js';
import { hasRoom } from './answers.js';

export const HISTORY_FORMAT = 'freesia-history';
/** The largest export file that is imported (bytes), as the console client. */
export const MAX_HISTORY = 256 * 1024 * 1024;

const EVENT_TYPES = new Set(['hello', 'leave', 'meta']);
const SHOWN = new Set([...ANSWERABLE, 'invite']);
const ANSWERS = new Set(ANSWER_TYPES);
const WARNINGS = new Set(['third-participant', 'forgery', 'forgery-own-name', 'contested']);

export class ArchiveError extends Error {
  constructor(code, message) { super(message || code); this.name = 'ArchiveError'; this.code = code; }
}

const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
/** The latest time a Date can hold (ms): a later one makes formatting throw. */
export const MAX_TIME = 8.64e15;
const isTime = (v) => isCount(v) && v <= MAX_TIME;
const str = (v) => (isString(v) ? v : '');

/** The `original` of an answer in an export file: {seq (null: not in the chat), ts, author, own, text | name, size}; null if it is none. */
function readOriginal(o) {
  if (!isObject(o) || !isTime(o.ts)) return null;
  const out = { seq: isCount(o.seq) ? o.seq : null, ts: o.ts, author: str(o.author), own: o.own === true };
  if (isString(o.text)) return { ...out, text: o.text };
  return isString(o.name) && isCount(o.size) ? { ...out, name: o.name, size: o.size } : null;
}

/**
 * Links the answers of a history, whose messages are in the order of
 * `seq`: `original.n` is the index of the message an answer refers to,
 * null if it is not in the file, and `reactions` on a message are those
 * that stand there, [{emoji, author, own, confirmed, third}], as many as a
 * chat keeps. A reaction on a message that is not there is held by the first
 * one, as in a chat (js/answers.js). The file tells senders apart by name
 * only, so two members of one name share their reactions here.
 */
function linkAnswers(messages) {
  const bySeq = new Map();
  const hosts = new Map();
  messages.forEach((m, n) => {
    delete m.reactions;
    const o = m.original;
    if (o) {
      const to = o.seq === null ? undefined : bySeq.get(o.seq);
      o.n = to ?? null;
      // a warning says that the reaction changed nothing, but for a third participant's
      if (m.type === 'reaction' && (!m.warning || m.warning === 'third-participant')) {
        const third = !!m.warning;
        const copy = JSON.stringify([o.ts, o.author, o.own, o.text, o.name, o.size]);
        let at = o.n ?? hosts.get(copy);
        if (at === undefined && m.on) hosts.set(copy, at = n);
        if (at !== undefined) {
          const host = messages[at];
          const by = (e) => e.author === m.author && e.own === m.own && e.third === third;
          const list = (host.reactions || []).filter((e) => e.emoji !== m.text || !by(e));
          if (m.on && hasRoom(list, by, (e) => e.own, m.own)) list.push({ emoji: m.text, author: m.author, own: m.own, confirmed: m.confirmed, third });
          if (list.length) host.reactions = list;
          else {
            delete host.reactions;
            if (hosts.get(copy) === at) hosts.delete(copy);
          }
        }
      }
    }
    if (ANSWERABLE.has(m.type) && !bySeq.has(m.seq)) bySeq.set(m.seq, n);
  });
}

/**
 * Reads an export file (text). Throws ArchiveError 'format' for a file that
 * is not a history of this format and version, 'toolarge' past MAX_HISTORY.
 * Returns {title, kind, exported, deleted, messages}, the messages in seq
 * order and cut to what this client uses; a message that breaks the
 * rules is skipped.
 */
export function parseHistory(text, { limit = true } = {}) {
  if (typeof text !== 'string') throw new ArchiveError('format', 'not a history file');
  // a UTF-16 unit is at least one byte in the file; a chat of this device is kept whatever its size
  if (limit && text.length > MAX_HISTORY) throw new ArchiveError('toolarge', 'the file is too large');
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    throw new ArchiveError('format', 'not a history file');
  }
  if (!isObject(o) || o.format !== HISTORY_FORMAT) throw new ArchiveError('format', 'not a history file');
  if (o.version !== 1) throw new ArchiveError('version', 'a history of another version');
  if (!Array.isArray(o.messages)) throw new ArchiveError('format', 'not a history file');
  const messages = [];
  for (const x of o.messages) {
    if (!isObject(x) || !isCount(x.seq) || !isTime(x.ts) || !isTime(x.server_ts) || !isString(x.type)) continue;
    const m = { seq: x.seq, ts: x.ts, serverTs: x.server_ts, author: str(x.author), own: x.own === true,
      confirmed: x.confirmed === true, type: x.type };
    switch (x.type) {
      case 'text':
        if (!isString(x.text)) continue;
        m.text = x.text;
        break;
      case 'file': {
        const f = x.file;
        if (!isObject(f) || !isString(f.name) || !isCount(f.size)) continue;
        m.file = { name: f.name, mime: str(f.mime), size: f.size };
        if (isString(f.path) && f.path) m.file.path = f.path;
        break;
      }
      case 'invite':
      case 'meta':
        m.title = str(x.title);
        break;
      case 'hello':
        m.name = str(x.name);
        break;
      case 'reply':
      case 'quote':
      case 'reaction':
        m.original = readOriginal(x.original);
        if (!isString(x.text) || !m.original) continue;
        m.text = x.text;
        if (x.type === 'reaction') m.on = x.on === true;
        if (x.type === 'quote') {
          if (!isString(x.fragment)) continue;
          m.fragment = x.fragment;
        }
        break;
      default:
        break;
    }
    if (isString(x.warning) && x.warning) m.warning = WARNINGS.has(x.warning) ? x.warning : 'other';
    messages.push(m);
  }
  messages.sort((a, b) => a.seq - b.seq);
  linkAnswers(messages);
  return {
    title: str(o.title), kind: o.kind === 'group' ? 'group' : 'direct',
    exported: isTime(o.exported) ? o.exported : 0, deleted: o.deleted === true, messages,
  };
}

/** A file name for the export of a chat: its title, with what file systems refuse taken out. */
export function historyFileName(title, ext = 'json') {
  // eslint-disable-next-line no-control-regex
  const base = String(title || '').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 60);
  return `${base || 'chat'} history.${ext}`;
}

const archiveKey = (id, n) => `archive/${id}/${n}`;

export class Archives {
  /** ctx: {db, chats (getter), account (getter), clock, emit} */
  constructor(ctx) {
    this.ctx = ctx;
    this.list = null; // archive records, read once
    this.removing = new Set(); // the records whose archives are being deleted
  }

  get db() { return this.ctx.db; }
  get chats() { return this.ctx.chats; }

  async _all() {
    if (!this.list) this.list = await this.db.archiveAll();
    return this.list;
  }

  _info(a) {
    return { id: a.id, title: a.title, kind: a.kind, exported: a.exported, imported: a.imported,
      deleted: a.deleted, count: a.count, attachedTo: a.attachedTo || null, chat: a.chat || null };
  }

  /** The archives on this device, the newest import first. */
  async archives() {
    return (await this._all()).map((a) => this._info(a)).sort((a, b) => b.imported - a.imported);
  }

  async get(id) {
    const a = (await this._all()).find((x) => x.id === id);
    if (!a) throw new ArchiveError('noarchive', 'no such archive');
    return a;
  }

  /** The archive attached to a chat, or null. */
  async ofChat(chatId) {
    const a = (await this._all()).find((x) => x.attachedTo === chatId);
    return a ? this._info(a) : null;
  }

  get store() { return this.ctx.fileStore; }

  /**
   * The local copy of a file message's file, if this device has all of
   * it: the store key, or null.
   */
  async _localFile(m) {
    if (m.type !== 'file' || !m.file?.file) return null;
    const d = m.download;
    // a sent file is in the store from its upload, also with no download
    if (d ? d.status !== 'complete' : !m.own) return null;
    return haveFile(this.store, m.file);
  }

  /**
   * The history of a chat in the export format: {out, files}, `out` the
   * JSON object and `files` the entry name -> store key of each file of
   * this device, when `files` is set (their messages then carry `path`).
   */
  async _history(chatId, { files: withFiles = false } = {}) {
    const chats = this.chats;
    const rt = chats.get(chatId);
    const view = chats.chatView(rt);
    const group = rt.rec.kind === 'group';
    const myName = this.ctx.account?.name || '';
    const peer = rt.rec.peerName || view.title || '';
    const messages = [];
    const files = new Map();
    for await (const m of messagesOf(this.db, chatId)) {
      if (!m.known || !m.valid || !(SHOWN.has(m.type) || EVENT_TYPES.has(m.type) || m.type === 'reaction')) continue;
      if (m.type === 'reaction' && !counts(m)) continue; // forged: it changed nothing, the chat shows only a warning in its place
      // one that somebody wrote in the user's name is not the user's
      const own = m.own && (!m.author || m.author.status === 'own');
      const v = chats.view(rt, m);
      const x = { seq: m.seq, ts: v.ts, server_ts: v.serverTs || 0 }; // the view's times: a later one would not be read back
      if (own) x.author = myName;
      else if (group) x.author = v.author?.name || '';
      else x.author = v.warning === 'third-participant' ? '' : peer;
      if (own) x.own = true;
      if (group && v.author?.confirmed) x.confirmed = true;
      x.type = m.type;
      switch (m.type) {
        case 'text': x.text = m.text; break;
        case 'file': {
          x.file = { name: m.file?.name || '', mime: m.file?.mime || '', size: m.file?.size || 0 };
          const key = withFiles ? await this._localFile(m) : null;
          if (key) {
            // the last part of the path at most 255 bytes, as file systems take
            // when the ZIP is unpacked by hand (a reader of the review 18 fix)
            const prefix = `${m.seq}-`;
            x.file.path = `files/${prefix}${safeFileName(m.file.name, 'file', 255 - prefix.length)}`;
            files.set(x.file.path, key);
          }
          break;
        }
        case 'invite': x.title = m.invite?.title || ''; break;
        case 'meta': x.title = m.title || ''; break;
        case 'hello': x.name = m.name || ''; break;
        case 'reply':
        case 'quote':
        case 'reaction': {
          const o = v.original;
          x.text = v.text;
          x.original = {};
          if (o.seq !== null) x.original.seq = o.seq;
          Object.assign(x.original, { ts: o.ts, author: o.own ? myName : (group ? o.name : o.name && peer) || '' });
          if (o.own) x.original.own = true;
          Object.assign(x.original, o.file ?? { text: o.text });
          if (m.type === 'quote') x.fragment = m.fragment;
          if (m.type === 'reaction' && m.on) x.on = true;
          break;
        }
        default: break;
      }
      if (v.warning) x.warning = v.warning;
      messages.push(x);
    }
    const out = { format: HISTORY_FORMAT, version: 1, exported: this.ctx.clock.now(), title: view.title || '', kind: rt.rec.kind };
    if (view.deleted) out.deleted = true;
    out.messages = messages;
    return { out, files, title: view.title };
  }

  /** What an export with files would hold: {files, bytes} of the files on this device. */
  async exportSize(chatId) {
    this.chats.get(chatId);
    let files = 0;
    let bytes = 0;
    for (const m of await this.db.msgOfType(chatId, 'file')) {
      if (!m.known || !m.valid || m.type !== 'file' || !(await this._localFile(m))) continue;
      files++;
      bytes += m.file.size;
    }
    return { files, bytes };
  }

  /**
   * The history of a chat as an export file: {name, blob}, and `text`
   * for the plain JSON. Shown messages and the members' arrivals,
   * departures and renamings, as this device has them; with `files`, a
   * ZIP that also holds the files this device has.
   */
  async exportChat(chatId, { files = false } = {}) {
    const h = await this._history(chatId, { files });
    const text = JSON.stringify(h.out, null, 1);
    if (!files) return { name: historyFileName(h.title), text, blob: new Blob([text], { type: 'application/json' }) };
    const entries = [{ name: 'history.json', data: new TextEncoder().encode(text), time: h.out.exported }];
    const byPath = new Map(h.out.messages.filter((x) => x.file?.path).map((x) => [x.file.path, x]));
    for (const [path, key] of h.files) {
      entries.push({ name: path, data: await this.store.blob(key), time: byPath.get(path).ts });
    }
    return { name: historyFileName(h.title, 'zip'), blob: await writeZip(entries) };
  }

  /**
   * Stores a parsed history as an archive. `fileOf(path, size)` gives the
   * Blob of a message's file, or null; each one found is copied into the
   * file store. A path serves only the first message that names it, so an
   * archive takes no more room than its ZIP. A failure (a full device, a
   * sign-out meanwhile) leaves nothing behind.
   */
  async _store(h, fileOf = null, extra = {}) {
    const id = b64u(random(16));
    const keys = [];
    const used = new Set();
    try {
      for (let n = 0; n < h.messages.length; n++) {
        const f = h.messages[n].file;
        if (!f) continue;
        const path = f.path;
        delete f.path;
        if (!path || !fileOf || used.has(path)) continue;
        used.add(path);
        if (this.closed) throw new ArchiveError('closed', 'signed out');
        const blob = await fileOf(path, f.size);
        if (!blob) continue;
        const key = archiveKey(id, n);
        keys.push(key);
        await this.store.import(key, blob);
        f.key = key;
      }
      const a = {
        id, title: h.title, kind: h.kind, exported: h.exported, imported: this.ctx.clock.now(),
        deleted: h.deleted, count: h.messages.length, attachedTo: null, answers: true, ...extra,
      };
      const list = await this._all();
      if (this.closed) throw new ArchiveError('closed', 'signed out');
      await this.db.archivePut(a, h.messages);
      list.push(a);
      this.ctx.emit('archives-changed', { id: a.id });
      return a;
    } catch (e) {
      for (const k of keys) await this.store.delete(k).catch(() => {});
      throw e;
    }
  }

  /**
   * Imports an export file as an archive; returns its info. `input` is
   * the file (a Blob: JSON, or a ZIP with its files) or the JSON's text.
   */
  async importHistory(input) {
    if (typeof input === 'string') return this._info(await this._store(parseHistory(input)));
    if (!(input instanceof Blob)) throw new ArchiveError('format', 'not a history file');
    if (!(await isZip(input))) {
      if (input.size > MAX_HISTORY) throw new ArchiveError('toolarge', 'the file is too large');
      return this._info(await this._store(parseHistory(await input.text())));
    }
    let entries;
    try {
      ({ entries } = await readZip(input));
    } catch {
      throw new ArchiveError('format', 'not a history file');
    }
    const first = new Map();
    for (const e of entries) if (!first.has(e.name)) first.set(e.name, e);
    const json = first.get('history.json');
    if (!json) throw new ArchiveError('format', 'not a history file');
    if (json.usize > MAX_HISTORY) throw new ArchiveError('toolarge', 'the file is too large');
    const jsonBlob = await entryBlob(input, json);
    if (!jsonBlob || (await crcOf(jsonBlob)) !== json.crc) throw new ArchiveError('format', 'not a history file');
    const h = parseHistory(await jsonBlob.text());
    return this._info(await this._store(h, async (path, size) => {
      const e = first.get(path);
      if (!e || e.usize !== size) return null;
      const blob = await entryBlob(input, e);
      return blob && (await crcOf(blob)) === e.crc ? blob : null;
    }));
  }

  /**
   * Keeps the history of a chat on this device as an archive, as its
   * export with files would have it: for the old chat after a direct chat
   * was replaced (plan 3.8, point 4) and for a deleted chat (point 3). The
   * files move: once the archive holds them (and `stored(a)` has run), the
   * chat's own copies of those files, and only those, are deleted, as
   * freeing its space does.
   */
  async archiveChat(chatId, extra = {}, stored = null) {
    // a chat deleted on the server has its archive, with its files
    const id = this.chats?.rt.get(chatId)?.rec.archived;
    const kept = id && (await this._all()).find((a) => a.id === id);
    if (kept) return this._info(kept);
    const rt = this.chats?.rt.get(chatId);
    if (rt) await this.chats.readBehind(rt); // the archive has the answers too, or is not made
    const h = await this._history(chatId, { files: true });
    const parsed = parseHistory(JSON.stringify(h.out), { limit: false });
    const taken = [];
    const a = await this._store(parsed, async (path) => {
      const key = h.files.get(path);
      const blob = key ? await this.store.blob(key) : null;
      if (blob) taken.push(key);
      return blob;
    }, extra);
    await stored?.(a);
    if (taken.length) await this.ctx.files?.freeSpace(chatId, new Set(taken)).catch(() => {});
    return this._info(a);
  }

  /**
   * A chat was deleted on the server: its history becomes an archive
   * (plan 3.8, point 3), once, and the chat leaves the chat list. A chat
   * with nothing to keep gets no archive. `rec.archived` keeps the
   * archive's id, '' for none.
   */
  keepDeleted(chatId) {
    this.keeping ??= new Map();
    const running = this.keeping.get(chatId);
    if (running) return running;
    const p = this._keepDeleted(chatId).finally(() => this.keeping.delete(chatId));
    this.keeping.set(chatId, p);
    return p;
  }

  async _keepDeleted(chatId) {
    const chats = this.chats;
    const rt = chats?.rt.get(chatId);
    if (!rt || rt.rec.state !== 'deleted' || this.closed) return null;
    try {
      await chats.readBehind(rt);
    } catch (e) {
      this.ctx.emit('error', { code: 'archive', chatId, message: String(e?.message || e) });
      return null; // kept at the next start (keepAllDeleted)
    }
    // kept already (the server told of the deletion first)
    if (rt.rec.archived !== undefined) {
      const a = (await this._all()).find((x) => x.id === rt.rec.archived);
      return a ? this._info(a) : null;
    }
    const mark = async (id) => {
      if (this.closed) throw new ArchiveError('closed', 'signed out');
      rt.rec.archived = id;
      await chats.save(rt);
    };
    // an archive kept before the chat record said so (the app was closed in between)
    const before = (await this._all()).find((x) => x.chat === chatId);
    if (before) {
      await mark(before.id);
      this.ctx.emit('chats-changed', { chatId });
      return this._info(before);
    }
    let any = false;
    for await (const m of messagesOf(this.db, chatId)) if ((any = m.known && m.valid && SHOWN.has(m.type))) break;
    // the record says it is kept before the chat's own copies of its files go
    const a = any ? await this.archiveChat(chatId, { chat: chatId }, (x) => mark(x.id)) : null;
    if (!a) await mark('');
    this.ctx.emit('chats-changed', { chatId });
    return a;
  }

  /**
   * Adds to the archive `a` of a deleted chat the replies, quotes and
   * reactions that an older version, which did not know them, left out of
   * it: they are among the chat's messages. What the archive holds stays as
   * it is, with the names and warnings of its day, and so do its files.
   * One write changes it whole, or not at all.
   */
  async _addAnswers(a) {
    const { out } = await this._history(a.chat);
    const now = parseHistory(JSON.stringify(out), { limit: false }).messages;
    const old = await this.db.archiveMsgs(a.id, 0, a.count);
    const held = new Set(old.map((m) => m.seq));
    const msgs = [...old, ...now.filter((m) => ANSWERS.has(m.type) && !held.has(m.seq))].sort((x, y) => x.seq - y.seq);
    linkAnswers(msgs);
    // deleted by the user meanwhile, or signed out
    if (this.closed || this.removing.has(a) || !this.list.includes(a)) return;
    const { count } = a;
    Object.assign(a, { answers: true, count: msgs.length });
    try {
      await (msgs.length > count ? this.db.archivePut(a, msgs) : this.db.archiveSet(a));
    } catch (e) {
      delete a.answers;
      a.count = count;
      throw e;
    }
    if (msgs.length > count) this.ctx.emit('archives-changed', { id: a.id });
    if (a.attachedTo) this.ctx.emit('messages-changed', { chatId: a.attachedTo });
  }

  /**
   * Archives the chats deleted before this version kept them (or before a
   * failure), and brings the archives an older version made up to date; one
   * failing does not stop the others.
   */
  async keepAllDeleted() {
    for (const rt of [...(this.chats?.rt.values() || [])]) {
      if (this.closed) return;
      if (rt.rec.state !== 'deleted' || rt.rec.pending || rt.behind) continue;
      try {
        const a = rt.rec.archived && (await this._all()).find((x) => x.id === rt.rec.archived);
        if (a && !a.answers) await this._addAnswers(a);
        if (rt.rec.archived === undefined) await this.keepDeleted(rt.rec.id);
      } catch (e) {
        if (e?.code !== 'closed') this.ctx.emit('error', { code: 'archive', chatId: rt.rec.id, message: String(e?.message || e) });
      }
    }
  }

  /** Stops keeping deleted chats and waits for those under way: before sign-out erases everything. */
  async close() {
    this.closed = true;
    await Promise.allSettled([...(this.keeping?.values() || [])]);
  }

  /** A deleted chat came back: its archive, if still here, is shown above it unless another is. */
  async chatBack(chatId, archiveId) {
    if (!archiveId) return;
    const list = await this._all();
    if (!list.some((x) => x.id === archiveId) || list.some((x) => x.attachedTo === chatId)) return;
    await this.attach(chatId, archiveId);
  }

  /** Messages of an archive, oldest first: the last `limit`, or those before index `before`. */
  async messages(id, { before, limit = 50 } = {}) {
    const a = await this.get(id);
    const end = before === undefined ? a.count : Math.max(0, Math.min(before, a.count));
    const from = Math.max(0, end - limit);
    const msgs = await this.db.archiveMsgs(id, from, end);
    return msgs.map((m, i) => archiveView(a, m, from + i));
  }

  /** Attaches an archive to a chat, in place of the one it had; an archive is attached to one chat at most. */
  async attach(chatId, id) {
    this.chats.get(chatId);
    const a = await this.get(id);
    const changed = new Set([chatId]);
    for (const x of await this._all()) {
      if (x.attachedTo === chatId && x !== a) {
        x.attachedTo = null;
        await this.db.archiveSet(x);
      }
    }
    if (a.attachedTo) changed.add(a.attachedTo);
    a.attachedTo = chatId;
    await this.db.archiveSet(a);
    this.ctx.emit('archives-changed', { id });
    for (const c of changed) this.ctx.emit('messages-changed', { chatId: c });
  }

  async detach(chatId) {
    let changed = false;
    for (const x of await this._all()) {
      if (x.attachedTo !== chatId) continue;
      x.attachedTo = null;
      await this.db.archiveSet(x);
      changed = true;
    }
    if (!changed) return;
    this.ctx.emit('archives-changed', {});
    this.ctx.emit('messages-changed', { chatId });
  }

  /**
   * Deletes an archive. The archive of a chat deleted on the server was
   * that chat's history: the chat's own messages go with it, and first, so
   * that an interrupted deletion leaves the archive to delete again.
   */
  async remove(id) {
    const a = await this.get(id);
    this.removing.add(a); // _addAnswers does not write it again
    try {
      await this._remove(a);
    } finally {
      this.removing.delete(a);
    }
  }

  async _remove(a) {
    const { id } = a;
    const kept = a.chat ? this.chats?.rt.get(a.chat) : null;
    if (kept && kept.rec.archived === id) await this.chats.eraseMessages(kept);
    await this.db.archiveDel(id);
    const prefix = `archive/${id}/`;
    for (const k of await this.store.keys()) if (k.startsWith(prefix)) await this.store.delete(k).catch(() => {});
    this.list = this.list.filter((x) => x !== a);
    // the deleted chat it was kept from has no history to open now
    if (kept && kept.rec.archived === id) {
      kept.rec.archived = '';
      await this.chats.save(kept);
      this.ctx.emit('chats-changed', { chatId: a.chat });
    }
    this.ctx.emit('archives-changed', { id });
    if (a.attachedTo) this.ctx.emit('messages-changed', { chatId: a.attachedTo });
  }

  /** Forgets what was read: after sign-out the stores are empty. */
  reset() { this.list = null; }
}

/**
 * The UI form of an archived message, close to a chat message's view
 * (chats.view): `archived` set, no `from`, no file to download, the
 * author's name as the file has it.
 */
export function archiveView(a, m, n) {
  const out = {
    archived: true, archive: a.id, n, seq: null, id: null, from: null, ts: m.ts, serverTs: m.serverTs,
    type: m.type, own: m.own, pending: false, shown: SHOWN.has(m.type), chatTitle: a.title,
  };
  if (ANSWERS.has(m.type)) {
    // a version that did not know answers imported them without what they say
    const o = m.original;
    out.shown = !!o && (m.type !== 'reaction' || !!m.reactions || (!!m.warning && m.warning !== 'third-participant'));
    if (o) {
      out.original = { seq: null, n: o.n, from: null, own: o.own, name: o.author || null, ts: o.ts };
      if (o.text !== undefined) out.original.text = o.text;
      else out.original.file = { name: o.name, size: o.size };
    }
    if (m.fragment !== undefined) out.fragment = m.fragment;
    if (m.type === 'reaction') out.on = m.on;
  }
  if (m.reactions) {
    out.reactions = m.reactions.map((e) => ({ emoji: e.emoji, from: null, own: e.own, third: !!e.third, author: e.own ? { status: 'own' }
      : { status: a.kind === 'group' ? 'member' : 'peer', name: e.author || null, confirmed: e.confirmed } }));
  }
  if (m.text !== undefined) out.text = m.text;
  if (m.file) out.file = { ...m.file };
  if (m.type === 'invite') out.invite = { title: m.title };
  if (m.type === 'meta') out.title = m.title;
  if (m.type === 'hello') out.name = m.name;
  out.author = m.own ? { status: 'own' } : { status: a.kind === 'group' ? 'member' : 'peer', name: m.author || null, confirmed: m.confirmed };
  if (m.warning) out.warning = m.warning;
  return out;
}
