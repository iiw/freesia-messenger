// Local storage: the stores of plan section 5.3 behind a small interface.
//
// MemoryStorage keeps everything in memory (tests, Node); IDBStorage keeps
// it in IndexedDB (the browser). Both implement the same async methods:
//
//   kvGet(name) kvSet(name, value) kvDel(name)
//   chatGet(id) chatPut(chat) chatAll() chatDel(id)
//   msgPut(m) msgGet(chatId, seq) msgById(chatId, id) msgList(chatId, {before, after, limit})
//   msgAll(chatId) msgEach(fn) msgDel(chatId, seq)
//   msgOfType(chatId, type, fn?)  the messages of one type in a chat, by seq; with fn, fn(m) for
//                       each instead, one in memory at a time
//   msgToFetch(chatId?)       file messages without a download status, of a chat or of all
//   msgKeysByFile(fileId)     [chatId, seq] of the messages that name a file
//   msgSearch(chatId?, match) messages whose text or file name `match` takes
//   msgSame(chatId, member, value, fn)  fn(m) for the messages whose `text` or `file.name` is `value`, by seq
//   msgPatch(chatId, seq, fields)  sets fields of a stored message, the others as they are by then
//   recordPut(chat, m, patches?)  a received message and its chat, and fields [{seq, fields}] of
//                       earlier messages of that chat: all or nothing
//   outboxPut(item) outboxGet(id) outboxDel(id) outboxAll()
//   outboxFile(item, fileId)  queue the message of an uploaded file and drop its transfer, both or neither
//   transferPut(t) transferGet(fileId) transferDel(fileId) transferAll()
//   archivePut(a, msgs) archiveSet(a) archiveAll() archiveMsgs(id, from, to) archiveDel(id)
//   clear()   erase everything (sign out)
//   close()
//
// Values are structured-cloned: Uint8Array, plain objects, arrays, strings,
// numbers and booleans. A message is keyed by [chatId, seq] and indexed by
// [chatId, id]; `chatId` is the base64url messages box identifier. An
// archive's messages (js/archives.js) are keyed by [archive id, n], n
// counting from 0 in the order of its file.
//
// The msgOfType, msgToFetch, msgKeysByFile, msgSearch and msgSame read what they
// name through indexes, not whole histories: a picture's message holds its
// thumbnail twice, about 80 KB, and a chat of 2 000 pictures took 250 ms
// and 160 MB of memory to read, each time the chat list was shown
// (review 16).

/** Whether a stored message is a file not yet downloaded, nor freed or missing (the auto-download's candidates). */
const toFetch = (m) => m.type === 'file' && !!m.file && !m.download;

/**
 * The access of one sign-in to a store (a storage of this module or a
 * file store): `store` has the store's methods. After end() a call neither
 * reaches the store nor ever returns, so whatever still runs for that
 * account (a download, a page of records) stops at its next read or
 * write. It cannot write into a store that was erased meanwhile, or that
 * another account uses by then.
 */
export class Access {
  constructor(store) {
    this.ended = false;
    this.calls = new Set(); // the calls that have not returned
    this.store = new Proxy(store, {
      get: (target, name) => {
        const method = target[name];
        if (typeof method !== 'function') return method;
        return (...args) => {
          if (this.ended) return new Promise(() => {});
          const result = method.apply(target, args);
          const call = Promise.resolve(result).then(() => {}, () => {}).then(() => { this.calls.delete(call); });
          this.calls.add(call);
          return result;
        };
      },
    });
  }

  /** Ends the access. Resolves when the calls made before it have returned. */
  async end() {
    this.ended = true;
    await Promise.all(this.calls);
  }
}

/**
 * The messages of a chat, by seq, `size` at a time: what has to go through
 * a whole history holds one page in memory, not all of it (pictures).
 */
export async function* messagePages(db, chatId, size = 200) {
  for (let after = -1; ;) {
    const page = await db.msgList(chatId, { after, limit: size });
    if (!page.length) return;
    yield page;
    after = page[page.length - 1].seq;
  }
}

/** The messages of a chat, by seq, read a page at a time (messagePages). */
export async function* messagesOf(db, chatId, size = 200) {
  for await (const page of messagePages(db, chatId, size)) yield* page;
}

const clone = (v) => (v === undefined ? undefined : structuredClone(v));

export class MemoryStorage {
  constructor() { this._reset(); }

  _reset() {
    this.kv = new Map();
    this.chats = new Map();
    this.messages = new Map(); // chatId -> Map(seq -> message)
    this.byId = new Map();     // chatId + ' ' + id -> seq
    this.outbox = new Map();
    this.transfers = new Map();
    this.archives = new Map();
    this.archived = new Map(); // archive id -> array of messages
  }

  async kvGet(k) { return clone(this.kv.get(k)); }
  async kvSet(k, v) { this.kv.set(k, clone(v)); }
  async kvDel(k) { this.kv.delete(k); }

  async chatGet(id) { return clone(this.chats.get(id)); }
  async chatPut(c) { this.chats.set(c.id, clone(c)); }
  async chatAll() { return [...this.chats.values()].map(clone); }
  async chatDel(id) { this.chats.delete(id); }

  async msgPut(m) {
    let per = this.messages.get(m.chatId);
    if (!per) this.messages.set(m.chatId, (per = new Map()));
    per.set(m.seq, clone(m));
    this.byId.set(m.chatId + ' ' + m.id, m.seq);
  }
  async msgDel(chatId, seq) {
    const per = this.messages.get(chatId);
    const m = per?.get(seq);
    if (!m) return;
    per.delete(seq);
    if (this.byId.get(chatId + ' ' + m.id) === seq) this.byId.delete(chatId + ' ' + m.id);
  }
  async msgPatch(chatId, seq, fields) {
    const m = this.messages.get(chatId)?.get(seq);
    if (m) this.messages.get(chatId).set(seq, { ...m, ...clone(fields) });
  }
  async recordPut(c, m, patches = []) {
    await this.msgPut(m);
    await this.chatPut(c);
    for (const { seq, fields } of patches) await this.msgPatch(m.chatId, seq, fields);
  }
  async msgGet(chatId, seq) { return clone(this.messages.get(chatId)?.get(seq)); }
  async msgById(chatId, id) {
    const seq = this.byId.get(chatId + ' ' + id);
    return seq === undefined ? undefined : this.msgGet(chatId, seq);
  }
  async msgList(chatId, { before = Infinity, after, limit = 50 } = {}) {
    const per = this.messages.get(chatId);
    if (!per) return [];
    if (after !== undefined) {
      return [...per.values()].filter((m) => m.seq > after).sort((a, b) => a.seq - b.seq).slice(0, limit).map(clone);
    }
    const all = [...per.values()].filter((m) => m.seq < before).sort((a, b) => a.seq - b.seq);
    return all.slice(Math.max(0, all.length - limit)).map(clone);
  }
  async msgAll(chatId) {
    const per = this.messages.get(chatId);
    return per ? [...per.values()].sort((a, b) => a.seq - b.seq).map(clone) : [];
  }
  async msgEach(fn) {
    for (const per of this.messages.values()) for (const m of per.values()) if (fn(clone(m)) === false) return;
  }
  // as IDBStorage's: what does not match is not cloned (`reads` counts what is, for tests)
  _pick(chatId, keep) {
    const pers = chatId === undefined ? [...this.messages.values()] : [this.messages.get(chatId) || new Map()];
    const out = [];
    for (const per of pers) for (const m of per.values()) if (keep(m)) out.push(m);
    this.reads = (this.reads || 0) + out.length;
    return out.sort((a, b) => (a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : a.seq - b.seq)).map(clone);
  }
  async msgOfType(chatId, type, fn) {
    const found = this._pick(chatId, (m) => m.type === type);
    if (!fn) return found;
    for (const m of found) fn(m);
    return undefined;
  }
  async msgToFetch(chatId) { return this._pick(chatId, toFetch); }
  async msgKeysByFile(fileId) {
    const out = [];
    for (const per of this.messages.values()) for (const m of per.values()) if (m.file?.file === fileId) out.push([m.chatId, m.seq]);
    return out;
  }
  async msgSame(chatId, member, value, fn) {
    for (const m of this._pick(chatId, (x) => (member === 'text' ? x.text : x.file?.name) === value)) fn(m);
  }
  async msgSearch(chatId, match) {
    return this._pick(chatId, (m) => (typeof m.text === 'string' && match(m.text)) || (typeof m.file?.name === 'string' && match(m.file.name)));
  }

  async outboxPut(i) { this.outbox.set(i.id, clone(i)); }
  async outboxFile(i, fileId) { await this.outboxPut(i); await this.transferDel(fileId); }
  async outboxGet(id) { return clone(this.outbox.get(id)); }
  async outboxDel(id) { this.outbox.delete(id); }
  async outboxAll() { return [...this.outbox.values()].sort((a, b) => a.order - b.order).map(clone); }

  async transferPut(t) { this.transfers.set(t.fileId, clone(t)); }
  async transferGet(id) { return clone(this.transfers.get(id)); }
  async transferDel(id) { this.transfers.delete(id); }
  async transferAll() { return [...this.transfers.values()].map(clone); }

  async archivePut(a, msgs) { this.archives.set(a.id, clone(a)); this.archived.set(a.id, clone(msgs)); }
  async archiveSet(a) { this.archives.set(a.id, clone(a)); }
  async archiveAll() { return [...this.archives.values()].map(clone); }
  async archiveMsgs(id, from, to) { return clone((this.archived.get(id) || []).slice(from, to)); }
  async archiveDel(id) { this.archives.delete(id); this.archived.delete(id); }

  async clear() { this._reset(); }
  async close() {}
}

// ---- IndexedDB ---------------------------------------------------------

// 1: the first stores and `archives`, never used; 2: `archives` dropped;
// 3: `archives` and `archiveMsgs` of js/archives.js; 4: the indexes of
// messages that msgOfType, msgToFetch, msgKeysByFile and msgSearch read.
const DB_VERSION = 4;
const STORES = ['kv', 'chats', 'messages', 'outbox', 'transfers', 'archives', 'archiveMsgs'];

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** fn(value) for every record of `index` in `range`, one after the other. */
function each(index, range, fn) {
  return new Promise((resolve, reject) => {
    const c = index.openCursor(range);
    c.onsuccess = () => {
      const cur = c.result;
      if (!cur) return resolve();
      fn(cur.value);
      cur.continue();
    };
    c.onerror = () => reject(c.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

/** A message as IDBStorage stores it: with `toFetch` for its index while it is a file to download. */
function stored(m) {
  if (toFetch(m)) return m.toFetch === 1 ? m : { ...m, toFetch: 1 };
  if (!('toFetch' in m)) return m;
  const { toFetch: _, ...rest } = m;
  return rest;
}

export class IDBStorage {
  /** Opens (and creates) the database `name`. Browser only. */
  static async open(name = 'freesia', indexedDB = globalThis.indexedDB) {
    const open = indexedDB.open(name, DB_VERSION);
    open.onupgradeneeded = (e) => {
      const db = open.result;
      if (e.oldVersion < 1) {
        db.createObjectStore('kv');
        db.createObjectStore('chats', { keyPath: 'id' });
        const m = db.createObjectStore('messages', { keyPath: ['chatId', 'seq'] });
        m.createIndex('byId', ['chatId', 'id'], { unique: false });
        db.createObjectStore('outbox', { keyPath: 'id' });
        db.createObjectStore('transfers', { keyPath: 'fileId' });
      }
      if (e.oldVersion >= 1 && e.oldVersion < 3 && db.objectStoreNames.contains('archives')) db.deleteObjectStore('archives');
      if (e.oldVersion < 3) {
        db.createObjectStore('archives', { keyPath: 'id' });
        db.createObjectStore('archiveMsgs');
      }
      if (e.oldVersion < 4) {
        // the browser fills an index from the stored messages itself; a
        // message without the index's fields is not in it
        const m = open.transaction.objectStore('messages');
        m.createIndex('byType', ['chatId', 'type'], { unique: false });
        m.createIndex('byFile', 'file.file', { unique: false });
        m.createIndex('byText', ['chatId', 'text'], { unique: false });
        m.createIndex('byFileName', ['chatId', 'file.name'], { unique: false });
        m.createIndex('toFetch', ['toFetch', 'chatId'], { unique: false });
        // toFetch is a field msgPut keeps: set it once on what is stored
        if (e.oldVersion >= 1) {
          const c = m.openCursor();
          c.onsuccess = () => {
            const cur = c.result;
            if (!cur) return;
            if (toFetch(cur.value)) cur.update({ ...cur.value, toFetch: 1 });
            cur.continue();
          };
        }
      }
    };
    // Another tab still holds the old version open: the upgrade waits until
    // it closes (a tab of this version closes on its own, see below).
    open.onblocked = () => console.warn('IndexedDB: waiting for another tab of Freesia to close');
    const db = await req(open);
    return new IDBStorage(db, name, indexedDB);
  }

  constructor(db, name, indexedDB) {
    this.db = db;
    this.name = name;
    this.idb = indexedDB;
    /** Called after a newer version of the client, in another tab, took the database over. */
    this.onversionchange = null;
    db.onversionchange = () => {
      db.close();
      this.onversionchange?.();
    };
  }

  async _get(store, key) {
    const tx = this.db.transaction(store, 'readonly');
    return req(tx.objectStore(store).get(key));
  }
  async _put(store, value, key) {
    const tx = this.db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    return done(tx);
  }
  async _del(store, key) {
    const tx = this.db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    return done(tx);
  }
  async _all(store) {
    const tx = this.db.transaction(store, 'readonly');
    return req(tx.objectStore(store).getAll());
  }

  kvGet(k) { return this._get('kv', k); }
  kvSet(k, v) { return this._put('kv', v, k); }
  kvDel(k) { return this._del('kv', k); }

  chatGet(id) { return this._get('chats', id); }
  chatPut(c) { return this._put('chats', c); }
  chatAll() { return this._all('chats'); }
  chatDel(id) { return this._del('chats', id); }

  msgPut(m) { return this._put('messages', stored(m)); }
  /** In transaction `tx`: reads the message and writes it back with `fields`, so no other write in between is lost. */
  _patch(tx, chatId, seq, fields) {
    const store = tx.objectStore('messages');
    const get = store.get([chatId, seq]);
    get.onsuccess = () => { if (get.result) store.put(stored({ ...get.result, ...fields })); };
  }
  msgPatch(chatId, seq, fields) {
    const tx = this.db.transaction('messages', 'readwrite');
    this._patch(tx, chatId, seq, fields);
    return done(tx);
  }
  async recordPut(c, m, patches = []) {
    const tx = this.db.transaction(['messages', 'chats'], 'readwrite');
    try {
      tx.objectStore('messages').put(stored(m));
      tx.objectStore('chats').put(c);
      for (const { seq, fields } of patches) this._patch(tx, m.chatId, seq, fields);
    } catch (e) {
      tx.abort(); // a value that cannot be stored
      throw e;
    }
    return done(tx);
  }
  msgDel(chatId, seq) { return this._del('messages', [chatId, seq]); }
  msgGet(chatId, seq) { return this._get('messages', [chatId, seq]); }
  async msgById(chatId, id) {
    const tx = this.db.transaction('messages', 'readonly');
    return req(tx.objectStore('messages').index('byId').get([chatId, id]));
  }
  async msgList(chatId, { before = Number.MAX_SAFE_INTEGER, after, limit = 50 } = {}) {
    const tx = this.db.transaction('messages', 'readonly');
    // the last `limit` before `before`, or the first `limit` after `after`
    const range = after === undefined
      ? IDBKeyRange.bound([chatId, 0], [chatId, before], false, true)
      : IDBKeyRange.bound([chatId, after], [chatId, Number.MAX_SAFE_INTEGER], true, false);
    const out = [];
    await new Promise((resolve, reject) => {
      const c = tx.objectStore('messages').openCursor(range, after === undefined ? 'prev' : 'next');
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur || out.length >= limit) return resolve();
        out.push(cur.value);
        cur.continue();
      };
      c.onerror = () => reject(c.error);
    });
    return after === undefined ? out.reverse() : out;
  }
  async msgAll(chatId) {
    const tx = this.db.transaction('messages', 'readonly');
    const range = IDBKeyRange.bound([chatId, 0], [chatId, Number.MAX_SAFE_INTEGER]);
    return req(tx.objectStore('messages').getAll(range));
  }
  async msgEach(fn) {
    const tx = this.db.transaction('messages', 'readonly');
    await new Promise((resolve, reject) => {
      const c = tx.objectStore('messages').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return resolve();
        if (fn(cur.value) === false) return resolve();
        cur.continue();
      };
      c.onerror = () => reject(c.error);
    });
  }

  async msgOfType(chatId, type, fn) {
    const index = this.db.transaction('messages', 'readonly').objectStore('messages').index('byType');
    const range = IDBKeyRange.only([chatId, type]);
    return fn ? each(index, range, fn) : req(index.getAll(range));
  }
  async msgToFetch(chatId) {
    const tx = this.db.transaction('messages', 'readonly');
    const range = chatId === undefined ? IDBKeyRange.bound([1, ''], [1, []]) : IDBKeyRange.only([1, chatId]);
    return req(tx.objectStore('messages').index('toFetch').getAll(range));
  }
  async msgKeysByFile(fileId) {
    const tx = this.db.transaction('messages', 'readonly');
    return req(tx.objectStore('messages').index('byFile').getAllKeys(IDBKeyRange.only(fileId)));
  }
  async msgSame(chatId, member, value, fn) {
    const tx = this.db.transaction('messages', 'readonly');
    const index = tx.objectStore('messages').index(member === 'text' ? 'byText' : 'byFileName');
    return each(index, IDBKeyRange.only([chatId, value]), fn);
  }
  /**
   * Reads the texts and file names from their indexes only (a key cursor
   * does not read the messages), then the messages that match.
   */
  async msgSearch(chatId, match) {
    const tx = this.db.transaction('messages', 'readonly');
    const store = tx.objectStore('messages');
    const range = chatId === undefined ? undefined : IDBKeyRange.bound([chatId], [chatId, []]);
    const keys = new Map(); // chatId + ' ' + seq -> primary key
    // both cursors in this transaction, without an await in between
    await Promise.all(['byText', 'byFileName'].map((index) => new Promise((resolve, reject) => {
      const c = store.index(index).openKeyCursor(range);
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return resolve();
        if (typeof cur.key[1] === 'string' && match(cur.key[1])) keys.set(cur.primaryKey.join(' '), cur.primaryKey);
        cur.continue();
      };
      c.onerror = () => reject(c.error);
    })));
    if (!keys.size) return [];
    const read = this.db.transaction('messages', 'readonly').objectStore('messages');
    return (await Promise.all([...keys.values()].map((k) => req(read.get(k))))).filter(Boolean);
  }

  outboxPut(i) { return this._put('outbox', i); }
  async outboxFile(i, fileId) {
    const tx = this.db.transaction(['outbox', 'transfers'], 'readwrite');
    tx.objectStore('outbox').put(i);
    tx.objectStore('transfers').delete(fileId);
    return done(tx);
  }
  outboxGet(id) { return this._get('outbox', id); }
  outboxDel(id) { return this._del('outbox', id); }
  async outboxAll() { return (await this._all('outbox')).sort((a, b) => a.order - b.order); }

  transferPut(t) { return this._put('transfers', t); }
  transferGet(id) { return this._get('transfers', id); }
  transferDel(id) { return this._del('transfers', id); }
  transferAll() { return this._all('transfers'); }

  async archivePut(a, msgs) {
    const tx = this.db.transaction(['archives', 'archiveMsgs'], 'readwrite');
    tx.objectStore('archives').put(a);
    const store = tx.objectStore('archiveMsgs');
    msgs.forEach((m, n) => store.put(m, [a.id, n]));
    return done(tx);
  }
  archiveSet(a) { return this._put('archives', a); }
  archiveAll() { return this._all('archives'); }
  async archiveMsgs(id, from, to) {
    if (to <= from) return [];
    const tx = this.db.transaction('archiveMsgs', 'readonly');
    return req(tx.objectStore('archiveMsgs').getAll(IDBKeyRange.bound([id, from], [id, to], false, true)));
  }
  async archiveDel(id) {
    const tx = this.db.transaction(['archives', 'archiveMsgs'], 'readwrite');
    tx.objectStore('archives').delete(id);
    tx.objectStore('archiveMsgs').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    return done(tx);
  }

  async clear() {
    const tx = this.db.transaction(STORES, 'readwrite');
    for (const s of STORES) tx.objectStore(s).clear();
    return done(tx);
  }

  async close() { this.db.close(); }
}
