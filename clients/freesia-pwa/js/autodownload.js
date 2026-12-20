// Automatic downloads (plan 5.8): while they are on, every file of every
// chat that this device does not have yet is downloaded, one at a time,
// newest first: files already in the history (a new device) and new ones
// as they arrive. The interface turns them on and off: its setting, and
// off while the app is in the background. Turning them off starts no new
// download; one running finishes.
//
// A file is taken while its message has no download status. Once a
// download ends, the message records 'complete', 'missing' or 'damaged',
// and freeing a chat's space records 'freed' (files.js), so none of these
// is downloaded again automatically; only the user's Download does that.
// A server that cannot be reached is skipped until a connection to it
// opens, the downloads are turned on again, or RETRY_MS pass; a download
// cut off this way keeps its parts and goes on from them (files.js).
// When a file does not fit on the device, there is one 'storage-full'
// warning and only smaller files are still taken: together at most half of
// what was free, the rest is for messages. This is kept for a day
// (ROOM_MS), or the same large file would be downloaded again, up to the
// point where it does not fit, at every start. If not even one part
// fitted, nothing more is downloaded until the next start.
//
// All messages are read once, when the downloads are first turned on;
// after that only the chats that changed, or whose server was skipped.
// The queue is kept while the downloads are off (the app in the
// background), so turning them on again reads nothing.

import { TRANSIENT } from './box.js';
import { isShown } from './messages.js';

/** Whether an error says the browser's storage is full (OPFS or IndexedDB). */
function isQuotaError(e) {
  const name = e && e.name;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

/** How long a server that could not be reached is skipped at most. */
const RETRY_MS = 15000;

/** How long the room found after a file did not fit is believed (ms): space may have been freed since. */
const ROOM_MS = 24 * 3600 * 1000;
const ROOM_KEY = 'auto-room'; // {bytes, at}

export class AutoDownload {
  /** ctx: {db, chats, files, emit, clock} */
  constructor(ctx) {
    this.ctx = ctx;
    this.on = false;
    this.room = Infinity;     // bytes that may still be downloaded; finite once a file did not fit
    this.roomAt = null;       // when that was found; null until the kept value is read
    this.passed = new Set();  // files larger than the room, not looked at again while it holds
    this.kept = false;        // whether the next start of the app uses it too
    this.told = false;        // the storage-full warning was given
    this.closed = false;
    this.queue = [];          // [{chatId, seq, ts}], the newest first
    this.scan = 'all';        // read before the next download: 'all', a Set of chat ids, or null
    this.stale = false;       // a read failed: read all at the next change
    this.later = new Set();   // servers that could not be reached
    this.timer = null;        // clears `later` after RETRY_MS
    this.failed = new Set();  // 'chatId seq' left for this session
    this.loop = null;         // the promise of the running loop
  }

  /** Turns the downloads on or off. Turning them on tries skipped servers again. */
  set(on) {
    on = !!on;
    if (on && !this.on) {
      this._retry([...this.later]);
      this._unstale();
      if (this.room < Infinity && this._old(this.roomAt)) {
        this.room = Infinity; // files passed over are tried again
        this.kept = false;
        this.passed.clear();
        this.scan = 'all';
      }
    }
    this.on = on;
    this._kick();
  }

  /** A new message view: a file goes to the front of the queue. */
  message(chatId, m) {
    if (!m || m.type !== 'file' || m.seq === null || m.pending || !m.shown || m.file?.download) return;
    this.queue.unshift({ chatId, seq: m.seq, ts: Infinity });
    this._kick();
  }

  /** Messages of a chat may have changed: read its messages again. */
  rescan(chatId) {
    this._unstale();
    if (this.scan !== 'all') (this.scan ??= new Set()).add(chatId);
    this._kick();
  }

  _unstale() {
    if (this.stale) {
      this.stale = false;
      this.scan = 'all';
    }
  }

  /** A connection to `server` opened: its files are tried again. */
  opened(server) {
    if (this.later.has(server)) this._retry([server]);
  }

  /** Stops skipping these servers and reads their chats' messages again. */
  _retry(servers) {
    for (const s of servers) this.later.delete(s);
    for (const rt of this.ctx.chats.rt.values()) {
      if (servers.includes(rt.rec.server)) this.rescan(rt.rec.id);
    }
  }

  /** Resolves when no download is running or queued (tests). */
  async idle() {
    while (this.loop) await this.loop;
  }

  close() {
    this.closed = true;
    this.on = false;
    if (this.timer) this.ctx.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Skips a server for now and tries it again after RETRY_MS. */
  _skip(server) {
    this.later.add(server);
    if (this.timer || this.closed) return;
    this.timer = this.ctx.clock.setTimeout(() => {
      this.timer = null;
      this._retry([...this.later]);
    }, RETRY_MS);
  }

  _active() { return this.on && !this.closed; }

  /** Whether `at` is more than ROOM_MS away; also in the future, after the device's clock was set back. */
  _old(at) { return !(Math.abs(this.ctx.clock.now() - at) < ROOM_MS); }

  /** The user freed space: the next start tries every file again. */
  spaceFreed() {
    this.kept = false;
    return this.ctx.db.kvDel(ROOM_KEY);
  }

  /** Reads the room an earlier run of the app found. */
  async _loadRoom() {
    const kept = await this.ctx.db.kvGet(ROOM_KEY);
    this.roomAt = kept?.at ?? this.ctx.clock.now();
    if (kept && !this._old(kept.at)) {
      this.room = kept.bytes;
      this.kept = true;
    }
  }

  /** Keeps the room for the next start. Best effort, the device is full: without it the next start finds out again. */
  _keepRoom() { return this.ctx.db.kvSet(ROOM_KEY, { bytes: this.room, at: this.roomAt }).catch(() => {}); }

  /**
   * A file did not fit; `written` bytes of it did, and were deleted again.
   * `shared`: another transfer may have taken the space for a moment only,
   * so the next start does not rely on it.
   */
  async _full(written, shared = false) {
    this.room = Math.floor(written / 2);
    this.roomAt = this.ctx.clock.now();
    this.kept = this.room > 0 && !shared;
    if (!this.told) {
      this.told = true;
      this.ctx.emit('warning', { code: 'storage-full', message: 'this device is out of space; files that do not fit are not downloaded automatically' });
    }
    if (this.kept) await this._keepRoom();
  }

  _kick() {
    if (this.loop || !this._active()) return;
    this.loop = this._run().catch(async (e) => {
      // reading the messages failed: read them all at the next change rather than loop
      this.queue = [];
      this.scan = null;
      this.stale = true;
      if (isQuotaError(e)) await this._full(0);
      else this.ctx.emit('error', { code: 'auto-download', message: String(e && e.message || e) });
    }).finally(() => {
      this.loop = null;
      // something arrived while the loop was ending
      if (this.queue.length || this.scan) this._kick();
    });
  }

  async _run() {
    if (this.roomAt === null) await this._loadRoom();
    while (this._active()) {
      if (this.scan) {
        const chats = this.scan === 'all' ? null : [...this.scan];
        this.scan = null;
        const found = await this._candidates(chats);
        // the queue as it is now: message() may have added to it meanwhile
        const queue = chats ? this.queue.filter((q) => q.ts === Infinity || !chats.includes(q.chatId)) : this.queue.filter((q) => q.ts === Infinity);
        const seen = new Set();
        this.queue = [...queue, ...found].filter((q) => {
          const id = q.chatId + ' ' + q.seq;
          return !seen.has(id) && seen.add(id);
        }).sort((a, b) => (b.ts - a.ts) || (a.ts === Infinity ? 0 : b.seq - a.seq)); // NaN: both new, keep their order
        continue;
      }
      const next = this.queue.shift();
      if (!next) return;
      const id = next.chatId + ' ' + next.seq;
      if (this.failed.has(id) || this.passed.has(id)) continue;
      let rt;
      try {
        rt = this.ctx.chats.get(next.chatId);
      } catch {
        continue; // the chat was removed
      }
      // a chat deleted on the server has no files box any more
      if (rt.rec.state === 'deleted' || this.later.has(rt.rec.server)) continue;
      try {
        const r = await this.ctx.files.download(next.chatId, next.seq, { auto: true, room: this.room });
        if (r === null && this.room < Infinity) this.passed.add(id);
        if (r?.fetched && this.room < Infinity) {
          this.room = Math.max(0, this.room - r.size);
          if (this.kept) await this._keepRoom();
        }
      } catch (e) {
        if (isQuotaError(e) && e.written === null) {
          // a part far into a file that claims to be huge: the device need not be full
          this.failed.add(id);
          continue;
        }
        if (isQuotaError(e)) {
          await this._full(e.written || 0, e.shared);
          continue;
        }
        // no connection: never final, the file waits for the server
        if (TRANSIENT.has(e?.code)) {
          this._skip(rt.rec.server);
          continue;
        }
        this.failed.add(id);
        this.ctx.emit('error', { code: 'auto-download', chatId: next.chatId, seq: next.seq, message: String(e && e.message || e) });
      }
    }
  }

  /** File messages without a download status, of these chats or of all, newest first. */
  async _candidates(chats) {
    const out = [];
    const take = (m) => {
      if (m.type === 'file' && m.file && !m.download && isShown(m)) {
        out.push({ chatId: m.chatId, seq: m.seq, ts: m.serverTs || m.ts || 0 });
      }
    };
    // only files not downloaded yet: this runs at every start
    if (chats) for (const id of chats) (await this.ctx.db.msgToFetch(id)).forEach(take);
    else (await this.ctx.db.msgToFetch()).forEach(take);
    return out.sort((a, b) => b.ts - a.ts || b.seq - a.seq);
  }
}
