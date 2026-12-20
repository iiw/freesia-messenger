// Boxes: put, get, del, subscriptions, cursors, generations, gap filling
// and own-record detection (draft sections "Boxes", "Commands",
// "Keepalive and Reconnection", "Receiving").
//
// A BoxManager keeps one Connection per server and the boxes the client
// follows. For every followed box it keeps a cursor and the generation,
// processes records strictly in increasing order of `seq`, one at a time,
// and hands each record to the box's handler.

import { Connection, WireError, realClock, sleep, retryWait, PROTOCOL_VERSION } from './wire.js';
import { bytesEqual } from './json.js';
import { serverId } from './keys.js';

export const LOST_JUMP = 2 ** 31; // a seq this far above the cursor: the server lost records

/**
 * Errors that are not the request's own fault (the connection was lost,
 * refused or closed, or the server could not be reached): whoever made the
 * request tries it again later.
 */
export const TRANSIENT = new Set(['lost', 'refused', 'unreachable', 'closed']);

const REREAD = Symbol('reread');
const GET_LIMIT = 100;
/** How often a request refused with `limit` and `retry` is sent again. */
const RETRIES = 20;
/**
 * How much the records of subscriptions that wait to be processed may take
 * up, per server. A server that sends more is cut off, and what it sent is
 * read again in portions: it could fill the memory otherwise.
 */
const BACKLOG_MAX = 64 * 1024 * 1024;
const RECORD_COST = 512;

const STORE_RETRY_MS = 5000; // the first try after a failed write to this device; doubled up to a minute
const STORE_RETRY_MAX_MS = 60000;

/**
 * Thrown by a box's onRecord when this device could not store what the
 * record brought (a full disk): the cursor stays below the record, which is
 * read again later. Any other error of onRecord skips the record: one that
 * always fails must not stop the box.
 */
export class NotStored extends Error {
  constructor(cause) { super(String(cause?.message || cause)); this.name = 'NotStored'; this.cause = cause; }
}

/** Runs a storage operation of onRecord; its failure becomes NotStored. */
export async function stored(operation) {
  try { return await operation; } catch (e) { throw new NotStored(e); }
}

/**
 * A followed box. Fields the owner may read: idText, server, kind, cursor,
 * gen, state ('active' | 'deleted' | 'recreated'), complete (true while a
 * record of every seq from 1 to the cursor has been received).
 */
class Box {
  constructor(spec) {
    this.keys = spec.keys;
    this.idText = spec.keys.idText;
    this.server = spec.server;
    this.kind = spec.kind || 'messages';
    this.cursor = spec.cursor || 0;
    this.gen = spec.gen ?? null;
    this.complete = spec.complete ?? (this.cursor === 0);
    this.priority = spec.priority || 0;
    this.live = spec.live !== false;
    this.handler = spec.handler || {};
    this.state = 'active';
    this.subscribedOn = null; // the Connection epoch the subscription belongs to
    this.chain = Promise.resolve();
    this.aside = new Map();   // seq -> {ts, record} kept aside while a gap is filled
    this.unacked = [];        // own records sent without an ok yet
    this.synced = false;      // a full sync finished on the current connection
    this.lostMark = 0;        // the seq at which a loss of records was last reported
    this.storeRetry = null;   // {timer, wait} while a record could not be stored
  }
}

export class BoxManager {
  /**
   * opts: {WebSocket, clock, timing, onStatus(server, status), onRefused(server),
   *   onNewerServer(server, version),
   *   onNotStored(error) records cannot be stored on this device (once until they can again),
   *        log(level, ...args)}
   */
  constructor(opts = {}) {
    this.opts = opts;
    this.clock = opts.clock || realClock;
    this.conns = new Map();   // serverId -> Connection
    this.boxes = new Map();   // idText -> Box
    this.pending = new Map(); // serverId -> Set of put entries waiting for a connection
    this.backlog = new Map(); // serverId -> bytes of subscription records not processed yet
    this.noPush = new Set();  // serverIds whose last `hi` had no `vapid`
    this.epochs = new Map();  // serverId -> number, raised on every `hi`
    this.knownServers = new Set();
    // Boxes known to exist: a get or a put on them succeeded in this session.
    this.existing = new Set();
    // Boxes whose first request was refused: never a first request again
    // until a later request on an accepted connection succeeds.
    this.doubtful = new Set();
    this.closed = false;
  }

  log(...a) { this.opts.log?.(...a); }

  /** Marks a server as one that accepted the client before (in an earlier session). */
  markKnown(server) {
    const sid = serverId(server);
    this.knownServers.add(sid);
    const c = this.conns.get(sid);
    if (c) c.acceptedBefore = true;
  }

  connection(server) {
    const sid = serverId(server);
    let c = this.conns.get(sid);
    if (c) return c;
    c = new Connection(server, {
      WebSocket: this.opts.WebSocket,
      clock: this.clock,
      timing: this.opts.timing,
      hooks: {
        firstRequest: (ctx) => this._firstRequest(sid, ctx),
        probe: () => this._probe(sid),
        wanted: () => this._wanted(sid),
        patient: () => [...this.boxes.values()].some((b) => b.kind === 'account' && serverId(b.server) === sid),
        onOpen: (hi) => this._onOpen(sid, server, hi),
        onLost: () => this._onLost(sid),
        onRefused: () => this._onRefused(sid, server),
        onFirstRefused: (idText) => this.doubtful.add(idText),
        onRecord: (h, r) => this._onRecord(sid, h, r),
        onGone: (id) => this._onGone(sid, id),
        onStatus: (s) => this.opts.onStatus?.(server, s),
      },
    });
    if (this.knownServers.has(sid)) c.acceptedBefore = true;
    if (this.closed) c.close(); // a request made after closeAll() opens nothing
    this.conns.set(sid, c);
    this.epochs.set(sid, 0);
    return c;
  }

  /** Whether the server's last `hi` came without `vapid`: push is off there (false while unknown). */
  pushOff(server) { return this.noPush.has(serverId(server)); }

  /** The VAPID key the server sent in `hi` (base64url), or null. */
  vapid(server) {
    const v = this.conns.get(serverId(server))?.hi?.vapid;
    return typeof v === 'string' ? v : null;
  }

  status(server) { return this.conns.get(serverId(server))?.status || 'idle'; }

  /**
   * Tries a refused server again at the user's request. Its boxes are no
   * longer doubtful: the server may only have been unwell, and with every
   * box doubtful a connection would have no first request to send.
   */
  retry(server) {
    const sid = serverId(server);
    for (const b of this._boxesOn(sid)) this.doubtful.delete(b.idText);
    for (const e of this.pending.get(sid) || []) this.doubtful.delete(e.keys.idText);
    this.conns.get(sid)?.retry();
  }

  /** Closes every connection (the app goes to the background, or signs out). */
  closeAll() {
    this.closed = true;
    for (const b of this.boxes.values()) this._storeWorks(b);
    for (const c of this.conns.values()) c.close();
    this.conns.clear();
    // puts waiting for a connection that will not come now
    for (const set of this.pending.values()) {
      for (const e of [...set]) if (!e.done) { e.done = true; e.resolve({ err: 'closed' }); }
    }
    this.pending.clear();
  }

  /** The network is back or the app is on screen again: servers that wait for their next attempt are tried soon. */
  wake() { for (const c of this.conns.values()) c.wake(); }

  /** Drops connections without forgetting boxes; they reconnect when needed. */
  dropAll() { for (const c of this.conns.values()) c.drop(); }

  // ---- following -----------------------------------------------------

  /**
   * Starts following a box. spec: {keys, server, kind, cursor, gen,
   * complete, priority, live, handler}. The handler may have:
   *   onRecord(box, {seq, ts, record, contiguous}) async: process one record
   *   onCursor(box)        the cursor or the generation changed: persist them
   *   onGone(box, reason)  'notfound' | 'gone' | 'recreated'
   *   onServerLost(box)    a seq or head more than 2^31 above the cursor
   *   onSynced(box)        a full read up to the head finished
   * Returns the Box. Following an already followed box returns it. A box
   * followed anew is asked about again, even if a first request for it was
   * refused: the connection may only have broken at that moment, and a box
   * that stays doubtful with no other one on the server is never read.
   */
  follow(spec) {
    const existing = this.boxes.get(spec.keys.idText);
    if (existing && existing.state === 'active') return existing;
    const box = new Box(spec);
    this.boxes.set(box.idText, box);
    this.doubtful.delete(box.idText);
    const conn = this.connection(box.server);
    conn.askAgain(box.idText);
    if (conn.isOpen) this._enqueue(box, () => this._sync(box));
    else conn.ensure();
    return box;
  }

  /** Whether the server has accepted the connection open now. */
  isOpen(server) { return !!this.conns.get(serverId(server))?.isOpen; }

  /** Stops following a box; records delivered later are ignored. */
  unfollow(box) {
    if (this.boxes.get(box.idText) === box) this.boxes.delete(box.idText);
    this._storeWorks(box);
    box.state = box.state === 'active' ? 'unfollowed' : box.state;
  }

  /** Runs `fn` after everything queued for the box (records are processed one at a time). */
  _enqueue(box, fn) {
    const p = box.chain.then(fn).catch((e) => {
      if (e instanceof WireError) return e.code;
      this.log('error', e);
      return 'error';
    });
    box.chain = p;
    return p;
  }

  /**
   * Reads the box up to its head (with `live`, subscribing). Resolves when
   * done with 'ok', 'lost', 'refused', 'unreachable', 'closed', 'gone'
   * (deleted or created again) or 'error'.
   */
  sync(box) { return this._enqueue(box, () => this._sync(box)); }

  /** Runs fn on the box's queue, when no record of the box is being processed. */
  exclusive(box, fn) { return this._enqueue(box, fn); }

  /** Resolves once every record queued for the box so far is processed. */
  settle(box) { return this._enqueue(box, () => 'ok'); }

  async _sync(box) {
    for (;;) {
      try {
        return await this._syncOnce(box);
      } catch (e) {
        if (e !== REREAD) throw e;
        // the server lost records: read the box again from 0
      }
    }
  }

  async _syncOnce(box) {
    if (box.state !== 'active') return 'gone';
    const conn = this.connection(box.server);
    const epoch = this.epochs.get(serverId(box.server));
    for (;;) {
      const subscribe = box.live && box.subscribedOn !== epoch;
      let resp;
      try {
        resp = await conn.request('get', {
          box: box.keys.idText, token: box.keys.tokenText,
          after: box.cursor, limit: GET_LIMIT, live: subscribe ? true : undefined,
        });
      } catch (e) {
        if (e instanceof WireError) return e.code; // 'lost': renewed on reconnect
        throw e;
      }
      if (box.state !== 'active') return 'gone';
      const f = resp.final;
      if (f.t !== 'err') this._confirm(box.idText);
      if (f.t === 'err') {
        if (f.code === 'notfound') { this.gone(box, 'notfound'); return 'gone'; }
        if (f.code === 'limit' && f.retry === undefined && subscribe) {
          this.log('warn', 'subscription limit reached on', box.server);
          box.live = false; // keep reading without a subscription
          continue;
        }
        const wait = f.code === 'limit' ? retryWait(f.retry) : null;
        if (wait !== null) {
          await sleep(this.clock, wait);
          continue;
        }
        this.log('warn', 'get failed', f.code);
        return 'error';
      }
      if (f.t !== 'end') return 'error';
      if (!this._checkGen(box, f.gen)) return 'gone';
      if (subscribe) box.subscribedOn = epoch;
      const recs = resp.recs.filter((r) => r.header.box === box.idText)
        .sort((a, b) => a.header.seq - b.header.seq);
      // Records kept aside by a gap fill that a lost connection stopped take
      // their place, also when the answer no longer holds them.
      const last = f.more ? recs.at(-1)?.header.seq ?? 0 : Infinity;
      for (const [seq, a] of box.aside) {
        if (seq <= last && !recs.some((r) => r.header.seq === seq)) recs.push({ header: { seq, ts: a.ts }, record: a.record });
      }
      recs.sort((a, b) => a.header.seq - b.header.seq);
      for (const r of recs) {
        if (box.state !== 'active') return 'gone';
        if (r.header.seq > box.cursor) await this._process(box, r.header.seq, r.header.ts, r.record);
        box.aside.delete(r.header.seq);
      }
      const head = typeof f.head === 'number' ? f.head : box.cursor;
      if (box.cursor > 0 && head > box.cursor + LOST_JUMP && head > box.lostMark) await this._serverLost(box, head);
      if (box.state !== 'active') return 'gone';
      if (!f.more) {
        if (head > box.cursor) {
          box.cursor = head;
          box.complete = false;
          await this._saveCursor(box);
        }
        box.synced = true;
        this._storeWorks(box); // also when the record it waited for is gone
        await box.handler.onSynced?.(box);
        return 'ok';
      }
      if (recs.length === 0) return 'ok'; // a server that says `more` must send a record
    }
  }

  _checkGen(box, gen) {
    if (typeof gen !== 'number') return true;
    if (box.gen === null) {
      box.gen = gen;
      this._saveCursor(box).catch(() => {}); // _storeFailed has it read again
      return true;
    }
    if (box.gen !== gen) {
      this.gone(box, 'recreated');
      return false;
    }
    return true;
  }

  /**
   * The server lost records. If the handler asks for it (the account box),
   * the box is read again from 0: REREAD unwinds to _sync.
   */
  async _serverLost(box, mark) {
    this.log('warn', 'server lost records of', box.idText);
    box.lostMark = mark; // the same loss is not reported again while reading again
    if (await box.handler.onServerLost?.(box)) {
      box.cursor = 0;
      box.complete = true;
      box.aside.clear();
      throw REREAD;
    }
  }

  /** Processes one record whose seq is above the cursor. */
  async _process(box, seq, ts, record) {
    if (seq > box.cursor + LOST_JUMP && box.cursor > 0 && seq > box.lostMark) await this._serverLost(box, seq);
    if (box.state !== 'active' || seq <= box.cursor) return;
    const contiguous = box.complete && seq === box.cursor + 1;
    // A record with the bytes of one we sent without an ok was stored.
    for (const e of box.unacked) {
      if (!e.done && bytesEqual(e.record, record)) {
        e.done = true;
        e.resolve({ ok: true, seq, gen: box.gen, detected: true });
      }
    }
    box.unacked = box.unacked.filter((e) => !e.done);
    try {
      await box.handler.onRecord?.(box, { seq, ts, record, contiguous });
    } catch (e) {
      if (e instanceof NotStored) {
        this._storeFailed(box, e);
        throw e;
      }
      this.log('error', 'record handler failed', e);
    }
    box.cursor = seq;
    box.complete = contiguous;
    await this._saveCursor(box);
    this._storeWorks(box);
  }

  /**
   * Persists the cursor. A failure stops this read like a record that was
   * not stored: the box is read again later, from the cursor in memory.
   */
  async _saveCursor(box) {
    try {
      await stored(box.handler.onCursor?.(box));
    } catch (e) {
      this._storeFailed(box, e);
      throw e;
    }
  }

  /** A record of the box, or its cursor, could not be stored on this device: the box is read again later. */
  _storeFailed(box, e) {
    const first = ![...this.boxes.values()].some((b) => b.storeRetry);
    const wait = Math.min((box.storeRetry?.wait ?? STORE_RETRY_MS / 2) * 2, STORE_RETRY_MAX_MS);
    if (box.storeRetry) this.clock.clearTimeout(box.storeRetry.timer);
    box.storeRetry = { wait, timer: this.clock.setTimeout(() => { if (box.state === 'active') this.sync(box); }, wait) };
    if (first) this.opts.onNotStored?.(e.cause);
  }

  _storeWorks(box) {
    if (box.storeRetry) this.clock.clearTimeout(box.storeRetry.timer);
    box.storeRetry = null;
  }

  /** A record from a subscription or our own put: in order, or a gap to fill. */
  async _deliverLive(box, seq, ts, record) {
    try {
      await this._deliverLiveInner(box, seq, ts, record);
    } catch (e) {
      if (e !== REREAD) throw e;
      await this._sync(box);
    }
  }

  async _deliverLiveInner(box, seq, ts, record) {
    if (box.state !== 'active' || seq <= box.cursor) return;
    if (seq === box.cursor + 1) {
      await this._process(box, seq, ts, record);
    } else {
      box.aside.set(seq, { ts, record });
      // what a gap fill that fails leaves aside is counted no more in the
      // backlog: bound it here, or a server that answers no gap fill fills it
      let kept = 0;
      for (const a of box.aside.values()) kept += a.record.length + RECORD_COST;
      if (kept > BACKLOG_MAX) {
        this.log('warn', 'too many records out of order from', box.server);
        box.aside.clear(); // read again from the cursor when it reconnects
        this.conns.get(serverId(box.server))?.drop();
        return;
      }
      await this._fillGap(box, seq);
    }
    // continue with records kept aside that now follow the cursor
    const keys = [...box.aside.keys()].sort((a, b) => a - b);
    for (const s of keys) {
      const a = box.aside.get(s);
      box.aside.delete(s);
      if (s > box.cursor && box.state === 'active') {
        // Records below the kept one that no answer held were deleted.
        await this._process(box, s, a.ts, a.record);
      }
    }
  }

  /**
   * Reads the records below `target`, a kept one. Throws a WireError when
   * no answer comes: the missing records are unread then, not deleted, so
   * the kept one waits for the next sync or the next record.
   */
  async _fillGap(box, target) {
    const conn = this.connection(box.server);
    for (;;) {
      if (box.state !== 'active' || box.cursor >= target - 1) return;
      const resp = await conn.request('get', { box: box.keys.idText, token: box.keys.tokenText, after: box.cursor, limit: GET_LIMIT });
      const f = resp.final;
      const wait = f.t === 'err' && f.code === 'limit' ? retryWait(f.retry) : null;
      if (wait !== null) { await sleep(this.clock, wait); continue; }
      if (f.t === 'err' && f.code === 'notfound') { this.gone(box, 'notfound'); return; }
      if (f.t === 'err') throw new WireError('lost'); // the server cannot read the box now
      if (f.t !== 'end' || !this._checkGen(box, f.gen)) return;
      const recs = resp.recs.sort((a, b) => a.header.seq - b.header.seq);
      let reached = false;
      for (const r of recs) {
        const s = r.header.seq;
        if (s >= target) { reached = true; break; }
        if (s > box.cursor) await this._process(box, s, r.header.ts, r.record);
      }
      if (reached || !f.more || recs.length === 0) return;
    }
  }

  /** The box was deleted (`notfound`, `gone`) or created again (`recreated`): it is no longer followed. */
  gone(box, reason) {
    if (box.state !== 'active') return;
    box.state = reason === 'recreated' ? 'recreated' : 'deleted';
    this._storeWorks(box); // nothing is read again
    for (const e of box.unacked) if (!e.done) { e.done = true; e.resolve({ err: 'notfound' }); }
    box.unacked = [];
    try { box.handler.onGone?.(box, reason); } catch (e) { this.log('error', e); }
  }

  // ---- connection hooks ----------------------------------------------

  _boxesOn(sid) {
    return [...this.boxes.values()].filter((b) => b.state === 'active' && serverId(b.server) === sid);
  }

  _confirm(idText) {
    this.existing.add(idText);
    this.doubtful.delete(idText);
  }

  /**
   * The first request of a connection: a server closes the connection
   * after a first request it does not accept, and counts that as a
   * failure. So, in this order: a get on a box known to exist (read or
   * written before; the account box first, then the chat used most
   * recently); a waiting put that creates its box (it carries the invite
   * code); a get on a followed box not yet known either way (a key just
   * entered). A box refused once is skipped until it is confirmed.
   */
  // draft "Silent Server": the first request must be one the server answers
  _firstRequest(sid, { exclude }) {
    const usable = (idText) => !exclude.has(idText) && !this.doubtful.has(idText);
    const live = this._boxesOn(sid).filter((b) => b.live && usable(b.idText))
      .sort((a, b) => b.priority - a.priority);
    const getOn = (b) => ({ t: 'get', members: { box: b.keys.idText, token: b.keys.tokenText, after: b.cursor, limit: 1 } });
    const known = live.find((b) => this.existing.has(b.idText) || b.cursor > 0);
    if (known) return getOn(known);
    const set = this.pending.get(sid);
    const creating = set && [...set].find((e) => !e.done && e.opts.invite !== undefined && usable(e.keys.idText));
    if (creating) {
      set.delete(creating);
      creating.sent++;
      const { onFinal, onError } = this._putHandlers(creating);
      const { expect, invite, owner } = creating.opts;
      return {
        t: 'put', record: creating.record,
        members: { box: creating.keys.idText, token: creating.keys.tokenText, expect, invite, owner },
        resolve: onFinal, reject: onError,
      };
    }
    return live[0] ? getOn(live[0]) : null;
  }

  _probe(sid) {
    const conn = this.conns.get(sid);
    const b = this._boxesOn(sid).filter((x) => x.live).sort((x, y) => y.priority - x.priority)[0];
    if (!conn || !b) return;
    // only the traffic matters: a lost connection is found by the probe timeout
    conn.request('get', { box: b.keys.idText, token: b.keys.tokenText, after: b.cursor, limit: 1 }).catch(() => {});
  }

  _wanted(sid) {
    if (this.closed) return false;
    if (this._boxesOn(sid).some((b) => b.live)) return true;
    return (this.pending.get(sid)?.size || 0) > 0;
  }

  _onOpen(sid, server, hi) {
    if (hi && typeof hi.vapid !== 'string') this.noPush.add(sid); else this.noPush.delete(sid);
    // a server of a newer protocol version: the client suggests an update
    // (draft, "Reader Rules"); the connection itself uses our version
    if (hi && hi.v > PROTOCOL_VERSION) this.opts.onNewerServer?.(server, hi.v);
    this.epochs.set(sid, (this.epochs.get(sid) || 0) + 1);
    this.knownServers.add(sid);
    const boxes = this._boxesOn(sid).filter((b) => b.live).sort((a, b) => b.priority - a.priority);
    for (const b of boxes) b.synced = false;
    const syncs = boxes.map((b) => this.sync(b));
    // Once the subscriptions are renewed, resend what was not acknowledged.
    Promise.all(syncs).then(() => this._resend(sid));
  }

  _onLost(sid) {
    for (const b of this._boxesOn(sid)) b.synced = false;
  }

  _onRefused(sid, server) {
    // Puts waiting for this server cannot be sent.
    const set = this.pending.get(sid);
    if (set) {
      for (const e of set) if (!e.done) { e.done = true; e.resolve({ err: 'refused' }); }
      set.clear();
    }
    this.opts.onRefused?.(server);
  }

  /**
   * The followed box `idText` on server `sid`. Only a box's own server may
   * speak for it: any other one the user has a chat on could name it as
   * well (its operator may be a member of the group), and would end the
   * chat with a `gone` or hide a message with a record.
   */
  _boxOf(sid, idText) {
    const box = this.boxes.get(idText);
    return box && serverId(box.server) === sid ? box : null;
  }

  _onRecord(sid, header, record) {
    const box = this._boxOf(sid, header.box);
    if (!box || box.state !== 'active') return;
    const { seq, ts } = header;
    const size = record.length + RECORD_COST;
    const backlog = (this.backlog.get(sid) || 0) + size;
    if (backlog > BACKLOG_MAX) {
      this.log('warn', 'too many new records at once from', box.server);
      this.conns.get(sid)?.drop(); // read again from the cursors when it reconnects
      return;
    }
    this.backlog.set(sid, backlog);
    this._enqueue(box, () => this._deliverLive(box, seq, ts, record))
      .finally(() => this.backlog.set(sid, this.backlog.get(sid) - size));
  }

  _onGone(sid, idText) {
    const box = this._boxOf(sid, idText);
    // after the records that came before it: the server no longer has them
    if (box) this._enqueue(box, () => this.gone(box, 'gone'));
  }


  // ---- commands ------------------------------------------------------

  /**
   * Stores a record. target: a followed Box, or {keys, server} for a box
   * not followed (a files box, or a box about to be created).
   * opts: {expect, invite, owner, stale}; once stale() is true the record
   * is not sent, or sent again, and the result is {err: 'stale'}.
   * Resolves with {ok:true, seq, gen} or {err: code, retry?}. A `limit`
   * with `retry` (a rate limit) is sent again after that time, up to 20
   * times, before it is reported. A put whose
   * connection is lost is sent again after reconnecting, once the
   * subscriptions are renewed; for a followed box, a record that arrives
   * with the same bytes is taken as acknowledged instead.
   */
  put(target, record, opts = {}) {
    const keys = target.keys;
    const server = target.server;
    const sid = serverId(server);
    const followed = target instanceof Box && target.state === 'active' && target.live ? target : null;
    return new Promise((resolve) => {
      const entry = { record, opts, keys, server, done: false, resolve: null, sent: 0 };
      entry.resolve = (v) => {
        this.pending.get(sid)?.delete(entry);
        resolve(v);
      };
      if (followed) followed.unacked.push(entry);
      entry.box = followed;
      this._sendPut(entry);
    });
  }

  _sendPut(entry) {
    if (entry.opts.stale?.()) {
      entry.done = true;
      entry.resolve({ err: 'stale' });
      return;
    }
    const conn = this.connection(entry.server);
    entry.sent++;
    const { expect, invite, owner } = entry.opts;
    const { onFinal, onError } = this._putHandlers(entry);
    conn.request('put', {
      box: entry.keys.idText, token: entry.keys.tokenText, expect, invite, owner,
    }, entry.record, entry.opts.stale).then(onFinal).catch(onError);
  }

  _putHandlers(entry) {
    const sid = serverId(entry.server);
    const onFinal = ({ final }) => {
      if (entry.done) return;
      if (final.t === 'ok') {
        entry.done = true;
        this._confirm(entry.keys.idText);
        const seq = final.seq, gen = final.gen;
        const box = entry.box || this.boxes.get(entry.keys.idText);
        if (box && box.state === 'active' && isFinite(seq)) {
          if (!this._checkGen(box, gen)) { entry.resolve({ ok: true, seq, gen, recreated: true }); return; }
          if (box.live) this._enqueue(box, () => this._deliverLive(box, seq, this.clock.now(), entry.record));
        }
        entry.resolve({ ok: true, seq, gen });
        return;
      }
      // as long as the server asks: an outage of its database answers
      // `limit` with `retry` too, and the user's message must not wait an hour
      const wait = final.t === 'err' && final.code === 'limit' ? retryWait(final.retry) : null;
      if (wait !== null) {
        // a rate limit: send it again after the time the server named
        sleep(this.clock, wait).then(() => { if (!entry.done && !this.closed) this._sendPut(entry); });
        return;
      }
      if (final.t === 'err') {
        entry.done = true;
        // a `limit` comes back without `retry`: the waiting the server asked
        // for is done here, and what it asks beyond that is not waited for
        entry.resolve({ err: knownCode(final.code) });
      }
    };
    const onError = (e) => {
      if (entry.done) return;
      if (e instanceof WireError && e.code === 'lost' && !this.closed) {
        // wait for the next connection
        let set = this.pending.get(sid);
        if (!set) this.pending.set(sid, (set = new Set()));
        set.add(entry);
        // The connection decided whether to reconnect before it told this
        // put: with no box to follow on the server, nothing else would.
        this.connection(entry.server).ensure();
        return;
      }
      entry.done = true;
      entry.resolve({ err: this.closed ? 'closed' : e instanceof WireError ? e.code : 'bad' });
    };
    return { onFinal, onError };
  }

  _resend(sid) {
    const set = this.pending.get(sid);
    if (!set || set.size === 0) return;
    const entries = [...set];
    set.clear();
    for (const e of entries) if (!e.done) this._sendPut(e);
  }

  /**
   * One get request; resolves with {final, recs}. Sent again up to 3 times
   * after a lost connection, and after a rate limit as _request() says.
   */
  async get(keys, server, { after = 0, limit, live } = {}) {
    return this._request(server, 'get', { box: keys.idText, token: keys.tokenText, after, limit, live: live ? true : undefined });
  }

  /**
   * Like get(), but answers `unreachable` once the server has had no
   * accepted connection for `ms`, instead of waiting for one.
   */
  async ask(keys, server, opts, ms = 10000) {
    let timer;
    const offline = new Promise((resolve) => {
      const look = () => {
        if (this.isOpen(server)) timer = this.clock.setTimeout(look, ms);
        else resolve({ final: { t: 'err', code: 'unreachable' }, recs: [] });
      };
      timer = this.clock.setTimeout(look, ms);
    });
    try {
      return await Promise.race([this.get(keys, server, opts), offline]);
    } finally {
      this.clock.clearTimeout(timer);
    }
  }

  /** del; resolves with the final frame. `notfound` counts as success for the caller. */
  async del(keys, server, { upto, owner } = {}) {
    return (await this._request(server, 'del', { box: keys.idText, token: keys.tokenText, upto, owner })).final;
  }

  /**
   * Any other request (push, here). With `once`, a rate limit is not waited
   * for, a lost connection not tried again, and an answer waited for at most
   * `once` ms: the caller tries again later, and one server cannot hold it.
   */
  async request(server, t, members, { once } = {}) {
    if (!once) return (await this._request(server, t, members)).final;
    let timer;
    const late = new Promise((resolve) => { timer = this.clock.setTimeout(() => resolve({ t: 'err', code: 'lost' }), once); });
    const asked = this.connection(server).request(t, members).then((r) => r.final,
      (e) => ({ t: 'err', code: e instanceof WireError ? e.code : 'bad' }));
    try {
      return await Promise.race([asked, late]);
    } finally {
      this.clock.clearTimeout(timer);
    }
  }

  /**
   * `here` on the connection open now, once: never queued for a later
   * connection, never sent again after a loss. Such a connection may open
   * while the user cannot see the app, and a `here` there would silence
   * notifications the user needs. Resolves with the final frame; `lost`
   * if no connection is open.
   */
  async here(server, endpoint) {
    const conn = this.conns.get(serverId(server));
    if (!conn?.isOpen) return { t: 'err', code: 'lost' };
    try {
      return (await conn.request('here', { endpoint })).final;
    } catch (e) {
      return { t: 'err', code: e instanceof WireError ? e.code : 'bad' };
    }
  }

  /** A request sent again after a lost connection (up to 3 times) or a rate limit (up to 20 times). */
  async _request(server, t, members) {
    const conn = this.connection(server);
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await conn.request(t, members);
        // a rate limit: wait as long as the server says, then send it again
        const wait = r.final.t === 'err' && r.final.code === 'limit' ? retryWait(r.final.retry) : null;
        if (wait !== null && attempt < RETRIES) {
          await sleep(this.clock, wait);
          continue;
        }
        return r;
      } catch (e) {
        if (e instanceof WireError && e.code === 'lost' && attempt < 3) continue;
        const code = e instanceof WireError ? e.code : 'bad';
        return { final: { t: 'err', code }, recs: [] };
      }
    }
  }
}

const KNOWN_CODES = new Set(['bad', 'denied', 'notfound', 'conflict', 'toolarge', 'limit', 'invite']);
/** An unknown error code is treated as `bad` (draft "Reader Rules"). */
function knownCode(code) { return KNOWN_CODES.has(code) ? code : 'bad'; }
