// The Freesia transport: one WebSocket connection to one server
// (draft sections "Transport", "Connection Establishment", "Commands").
//
// A Connection numbers requests, sends `put` as binary frames, collects
// the frames of each response, hands subscription frames to its hooks,
// keeps the connection alive with probing `get`s (browsers cannot see
// WebSocket Pings), reconnects with backoff and jitter, and tells a
// refused connection (closed before `hi`) from a lost one.
//
// It knows nothing about boxes: the hooks, supplied by box.js, choose the
// first request of a connection and the probe, and receive subscription
// records.

import { parse, stringify, obj, isObject, isUint, isString, utf8, concat, isB64u } from './json.js';

export const PROTOCOL_VERSION = 1;

const DEFAULT_TIMING = {
  connect: 20000,     // give up on a server that does not answer at all
  idleProbe: 30000,   // send a probing get after this long without a frame
  probeTimeout: 45000, // the connection is lost if nothing arrives after the probe
  backoffMin: 1000,
  backoffMax: 60000,
  // The backoff starts again from backoffMin only after a connection
  // stayed open this long, so a server that accepts and soon closes is
  // not hammered.
  stableAfter: 30000,
};

export class WireError extends Error {
  /**
   * code: 'lost' (the connection closed before the response),
   *       'refused' (the server closed the connection before `hi`),
   *       'unreachable' (no WebSocket connection could be opened),
   *       'closed' (the Connection was shut down by the client).
   */
  constructor(code, message) { super(message || code); this.name = 'WireError'; this.code = code; }
}

/** Default clock: real timers and Math.random for jitter. */
export const realClock = {
  now: () => Date.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (t) => clearTimeout(t),
  random: () => Math.random(),
};

/** Resolves after `ms` on the clock. */
/** How many records a get without `limit` asks for (draft "get: Read Records"). */
const GET_DEFAULT_LIMIT = 100;

/**
 * The time to wait before a request refused with `limit` and `retry` is
 * sent again, or null when it is not to be sent again: a server that asks
 * for more than a minute, or for no time at all, would hold the client or
 * keep it busy.
 */
export function retryWait(retry) {
  return typeof retry === 'number' && retry >= 0 && retry <= RETRY_MAX_MS ? Math.max(retry, RETRY_MIN_MS) : null;
}
const RETRY_MIN_MS = 100;
const RETRY_MAX_MS = 60000;

export function sleep(clock, ms) { return new Promise((r) => clock.setTimeout(r, ms)); }

/**
 * Runs `fn` an hour after arm(), once however often it is armed meanwhile;
 * cancel() stops a waiting run, and nothing runs after close().
 */
export class RetryTimer {
  constructor(clock, fn) { this.clock = clock; this.fn = fn; this.timer = null; this.closed = false; }
  arm() {
    if (this.timer || this.closed) return;
    this.timer = this.clock.setTimeout(() => { this.timer = null; this.fn(); }, 3600 * 1000);
  }
  cancel() {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }
  close() { this.cancel(); this.closed = true; }
}

/** binary frame = uint16(L) || header || record */
export function encodeBinaryFrame(headerText, record) {
  const h = utf8(headerText);
  if (h.length < 1 || h.length > 65535) throw new Error('header length out of range');
  return concat(Uint8Array.of(h.length >> 8, h.length & 255), h, record);
}

/** Returns {header, record} or null for a malformed binary frame. */
export function decodeBinaryFrame(bytes) {
  if (bytes.length < 3) return null;
  const L = (bytes[0] << 8) | bytes[1];
  if (L === 0 || L > bytes.length - 2) return null;
  let header;
  try { header = parse(bytes.subarray(2, 2 + L)); } catch { return null; }
  if (!isObject(header)) return null;
  return { header, record: bytes.slice(2 + L) };
}

/**
 * Builds a request header with the members in the draft's order:
 * t, v (first request only), n, then the command's members.
 */
export function requestHeader(t, n, members, first) {
  const h = obj({ t, v: first ? PROTOCOL_VERSION : undefined, n });
  for (const k of Object.keys(members)) if (members[k] !== undefined) h[k] = members[k];
  return h;
}

const validN = (n) => isUint(n) && n >= 1;
const FIRST_COMMANDS = new Set(['get', 'put', 'del', 'push']);

export class Connection {
  /**
   * @param {string} url server address
   * @param {object} opts
   *   WebSocket: constructor (defaults to globalThis.WebSocket)
   *   clock: {now, setTimeout, clearTimeout, random}
   *   timing: overrides of DEFAULT_TIMING
   *   hooks: {
   *     firstRequest({exclude:Set<boxText>, acceptedBefore}) -> {t, members, record?, resolve?, reject?} | null
   *     probe() -> void          send a probing request (with conn.request)
   *     wanted() -> boolean      whether to stay connected / reconnect
   *     patient() -> boolean     whether requests wait for a server that cannot be reached
   *     onOpen(hi)               after `hi`: renew subscriptions, resend
   *     onLost()                 the connection was lost after `hi`
   *     onRefused()              every box was tried and refused
   *     onRecord(header, record) a record delivered through a subscription
   *     onGone(boxText)
   *     onStatus(status)         'connecting' | 'open' | 'waiting' | 'refused' | 'idle'
   *   }
   */
  constructor(url, opts = {}) {
    this.url = url;
    this.WebSocket = opts.WebSocket || globalThis.WebSocket;
    this.clock = opts.clock || realClock;
    this.timing = { ...DEFAULT_TIMING, ...(opts.timing || {}) };
    this.hooks = opts.hooks || {};
    this.status = 'idle';
    this.ws = null;
    this.hi = null;
    this.acceptedBefore = false;
    this.tried = new Set();
    this.queue = [];        // requests waiting to be sent
    this.inflight = new Map(); // n -> request
    this.nextN = 1;
    this.backoff = 0;
    this.timer = null;      // reconnection timer
    this.nextAt = 0;        // when it fires
    this.kaTimer = null;    // keepalive timer
    this.lastRx = 0;
    this.probing = false;
    this.firstReq = null;
    this.unreached = false; // the last attempt to connect failed
    this.shut = false;
  }

  get isOpen() { return this.status === 'open'; }

  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.hooks.onStatus?.(s);
  }

  /**
   * Sends a request. `t` is the command, `members` its members in table
   * order, `record` the record bytes for `put`. Resolves with
   * {final, recs:[{header, record}]} where final is the ok, end or err
   * frame; rejects with WireError. A `put` waits for the server, and so
   * does everything for the account's own server (hooks.patient). Any
   * other request to a server that cannot be reached fails with
   * `unreachable`: one contact's server must not hold up the rest. A
   * request whose stale() says true is not sent and fails with `stale`.
   */
  request(t, members, record = null, stale = null) {
    if (this.shut) return Promise.reject(new WireError('closed'));
    if (this.status === 'refused') return Promise.reject(new WireError('refused'));
    return new Promise((resolve, reject) => {
      const req = { t, members, record, stale, resolve, reject, recs: [], box: members.box };
      if (this.status === 'open') this._send(req, false);
      else {
        this.queue.push(req);
        // a fresh attempt answers the caller now, not after the delay
        if (this.status === 'idle' || (this.status === 'waiting' && this.unreached && !this._waits(req))) this._connect();
      }
    });
  }

  /** Whether a request stays queued while the server cannot be reached. */
  _waits(req) { return req.t === 'put' || !!this.hooks.patient?.(); }

  /** Rejects the waiting requests that need not be sent any more: their stale() says so. */
  _dropStale() {
    const gone = this.queue.filter((r) => r.stale?.());
    if (gone.length === 0) return;
    this.queue = this.queue.filter((r) => !gone.includes(r));
    for (const r of gone) r.reject(new WireError('stale'));
  }

  /** Whether something still waits for this server: a request, or a box to follow. */
  _needed() { return this.queue.length > 0 || (this.hooks.wanted?.() ?? false); }

  /** A box is followed anew: a first request may name it, whatever came of an earlier one. */
  askAgain(box) { this.tried.delete(box); }

  /** Starts connecting if idle (used when the box layer wants to follow boxes). */
  ensure() {
    if (this.shut || this.status === 'refused') return;
    if (this.status === 'idle') this._connect();
  }

  /** Tries again after a refusal, at the user's request. */
  retry() {
    if (this.shut) return;
    if (this.status === 'refused') {
      this.tried.clear();
      this.backoff = 0;
      this._setStatus('idle');
    }
    this.ensure();
  }

  /**
   * Something changed that makes the next attempt likely to succeed: the
   * network is back, or the app is on screen again. The delays start again
   * from the shortest one, and a longer wait under way ends.
   */
  wake() {
    if (this.shut || this.isOpen) return;
    this.backoff = 0;
    const left = this.nextAt - this.clock.now();
    // a time that is past says nothing: timers stand still while a device sleeps
    if (!this.timer || (left > 0 && left <= this.timing.backoffMin)) return;
    this.clock.clearTimeout(this.timer);
    this.timer = null;
    this._scheduleReconnect(true);
  }

  /** Drops the current connection (for example when the app goes to the background). */
  drop() {
    if (this.ws) this._closed(true, true);
  }

  /** Shuts the connection down for good. */
  close() {
    this.shut = true;
    if (this.timer) { this.clock.clearTimeout(this.timer); this.timer = null; }
    if (this.ws) this._closed(true);
    this._failAll(new WireError('closed'));
    this._setStatus('idle');
  }

  _failAll(err) {
    const all = [...this.inflight.values(), ...this.queue];
    if (this.firstReq && !all.includes(this.firstReq)) all.push(this.firstReq);
    this.inflight.clear();
    this.queue = [];
    this.firstReq = null;
    for (const r of all) r.reject?.(err);
  }

  _connect() {
    if (this.timer) { this.clock.clearTimeout(this.timer); this.timer = null; }
    this._setStatus('connecting');
    this.hi = null;
    this.nextN = 1;
    this.sawOpen = false;
    let ws;
    try {
      ws = new this.WebSocket(this.url);
    } catch (e) {
      this._afterClose(false, false);
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => { if (this.ws === ws) this._onSocketOpen(); };
    ws.onmessage = (ev) => { if (this.ws === ws) this._onMessage(ev.data); };
    ws.onerror = () => {};
    ws.onclose = () => { if (this.ws === ws) this._closed(false); };
    this._armKeepalive(this.timing.connect);
  }

  _onSocketOpen() {
    this.sawOpen = true;
    this._dropStale();
    const pick = this.hooks.firstRequest?.({ exclude: this.tried, acceptedBefore: this.acceptedBefore }) || null;
    // no followed box is left to try: what waits may name one that exists
    // (a new box with an invite code); `here` is never the first request
    const waiting = this.queue.findIndex((r) => FIRST_COMMANDS.has(r.t) && !this.tried.has(r.box));
    let req;
    if (pick) {
      req = { picked: true, t: pick.t, members: pick.members, record: pick.record || null, box: pick.members.box,
        recs: [], resolve: pick.resolve || (() => {}), reject: pick.reject || (() => {}) };
    } else if (waiting >= 0) {
      req = this.queue.splice(waiting, 1)[0];
    } else if (this.acceptedBefore && this.tried.size > 0 && this._needed()) {
      this._refused();
      return;
    } else {
      // nothing to say, or nothing here is followed any more: close quietly
      this._closed(true, true);
      return;
    }
    this.firstReq = req;
    this._send(req, true);
    this._touch();
  }

  _send(req, first) {
    const n = this.nextN++;
    req.n = n;
    const header = requestHeader(req.t, n, req.members, first);
    const text = stringify(header);
    this.inflight.set(n, req);
    try {
      if (req.t === 'put') this.ws.send(encodeBinaryFrame(text, req.record || new Uint8Array(0)));
      else this.ws.send(text);
    } catch {
      // the close event follows
    }
  }

  _touch() {
    this.lastRx = this.clock.now();
    this.probing = false;
    this._armKeepalive(this.timing.idleProbe);
  }

  _armKeepalive(ms) {
    if (this.kaTimer) this.clock.clearTimeout(this.kaTimer);
    this.kaTimer = this.clock.setTimeout(() => this._keepalive(), ms);
  }

  _keepalive() {
    this.kaTimer = null;
    if (!this.ws) return;
    if (!this.probing) {
      if (this.status !== 'open') {
        // no `hi` within the probe window: give up on this socket
        this._closed(true);
        return;
      }
      this.probing = true;
      try { this.hooks.probe?.(); } catch { /* ignore */ }
      this._armKeepalive(this.timing.probeTimeout);
    } else {
      this._closed(true); // nothing arrived after the probe: the connection is lost
    }
  }

  _protocolError() {
    // A frame we cannot parse (draft "Protocol Errors"): close and reconnect with the delay.
    this._closed(true);
  }

  _onMessage(data) {
    this._touch();
    let header, record = null;
    if (typeof data === 'string') {
      try { header = parse(data); } catch { return this._protocolError(); }
      if (!isObject(header)) return this._protocolError();
    } else {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const f = decodeBinaryFrame(bytes);
      if (!f) return this._protocolError();
      header = f.header; record = f.record;
    }
    const t = header.t;
    if (!isString(t)) return this._protocolError();
    switch (t) {
      case 'hi': {
        if (!isUint(header.v) || !isUint(header.max_record)) return this._protocolError();
        if (this.hi) return; // a second hi is ignored
        this.hi = header;
        this.acceptedBefore = true;
        this.unreached = false;
        this.tried.clear();
        this.openedAt = this.clock.now();
        this._setStatus('open');
        this._dropStale();
        const queued = this.queue;
        this.queue = [];
        for (const r of queued) this._send(r, false);
        this.firstReq = null;
        try { this.hooks.onOpen?.(header); } catch (e) { console.error(e); }
        return;
      }
      case 'rec': {
        if (record === null || !isB64u(header.box, 32) || !isUint(header.seq) || !isUint(header.ts)) return this._protocolError();
        if (Object.hasOwn(header, 'n')) {
          const req = this.inflight.get(header.n);
          if (req && req.t === 'get') {
            // Only what was asked for: records of this box, in increasing
            // seq, at most `limit` (draft "get: Read Records"). Whatever else
            // a server sends would be kept in memory until the answer ends.
            const m = req.members;
            const last = req.recs.at(-1)?.header.seq ?? m.after ?? 0;
            if (req.recs.length >= (m.limit ?? GET_DEFAULT_LIMIT) || header.box !== m.box || header.seq <= last) return this._protocolError();
            req.recs.push({ header, record });
          }
          return;
        }
        try { this.hooks.onRecord?.(header, record); } catch (e) { console.error(e); }
        return;
      }
      case 'ok': case 'end': case 'err': {
        if (!validN(header.n)) return this._protocolError();
        const req = this.inflight.get(header.n);
        if (!req) return;
        this.inflight.delete(header.n);
        if (t === 'err' && !isString(header.code)) header.code = 'bad';
        req.resolve({ final: header, recs: req.recs });
        return;
      }
      case 'gone': {
        if (!isB64u(header.box, 32)) return;
        try { this.hooks.onGone?.(header.box); } catch (e) { console.error(e); }
        return;
      }
      default:
        return; // unknown frames are ignored
    }
  }

  _refused() {
    const ws = this.ws;
    this._detach();
    try { ws?.close(1000); } catch { /* ignore */ }
    this._setStatus('refused');
    this._failAll(new WireError('refused'));
    try { this.hooks.onRefused?.(); } catch (e) { console.error(e); }
  }

  _detach() {
    if (this.kaTimer) { this.clock.clearTimeout(this.kaTimer); this.kaTimer = null; }
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; ws.onerror = () => {}; }
    return ws;
  }

  /**
   * The socket closed, or we close it (`byUs`), maybe for a reason that
   * says nothing about the server (`quiet`).
   */
  _closed(byUs, quiet = false) {
    const hadHi = this.hi !== null;
    const sawOpen = this.sawOpen;
    const ws = this._detach();
    if (byUs) { try { ws?.close(1000); } catch { /* ignore */ } }
    // only the server can refuse: a socket closed here (the app goes to the
    // background, or nothing arrives) says nothing about its box
    this._afterClose(hadHi, sawOpen && !byUs, quiet);
  }

  _afterClose(hadHi, sawOpen, quiet = false) {
    const first = this.firstReq;
    this.firstReq = null;
    if (hadHi) {
      // lost, not refused, whatever the status code
      if (this.clock.now() - this.openedAt >= this.timing.stableAfter) this.backoff = 0;
      const pending = [...this.inflight.values(), ...this.queue];
      this.inflight.clear();
      this.queue = [];
      for (const r of pending) r.reject(new WireError('lost'));
      try { this.hooks.onLost?.(); } catch (e) { console.error(e); }
      this._scheduleReconnect();
      return;
    }
    // closed before hi
    this.inflight.clear();
    if (this.shut) return;
    if (sawOpen && first) {
      if (!this.acceptedBefore) {
        // The server did not accept the address, the invite code or the
        // key. The caller learns it from the error; a later request tries
        // again.
        first.reject(new WireError('refused'));
        this._failAll(new WireError('refused'));
        this._setStatus('idle');
        return;
      }
      // The box named may have been deleted: try the others, one by one.
      if (first.box) {
        this.tried.add(first.box);
        try { this.hooks.onFirstRefused?.(first.box); } catch (e) { console.error(e); }
      }
      first.reject(new WireError('lost'));
      this._scheduleReconnect(true);
      return;
    }
    // a request the box layer picked is picked again, or is kept there
    if (first?.picked && this.acceptedBefore) first.reject(new WireError('lost'));
    else if (first) this.queue.unshift(first);
    if (!this.acceptedBefore) {
      // could not reach a server we never talked to
      this._setStatus('idle');
      this._failAll(new WireError('unreachable'));
      return;
    }
    if (quiet) { this._scheduleReconnect(); return; }
    this.unreached = true;
    const failed = this.queue.filter((r) => !this._waits(r));
    this.queue = this.queue.filter((r) => this._waits(r));
    // planned first: a caller that asks again at once must find the delay
    this._scheduleReconnect();
    for (const r of failed) r.reject(new WireError('unreachable'));
  }

  _scheduleReconnect(force = false) {
    if (this.shut) return;
    if (!force && !this._needed()) {
      // what was refused belongs to the attempts that end here: a request
      // made later, even for one of those boxes, must reach the server
      this.tried.clear();
      this._setStatus('idle');
      return;
    }
    const base = Math.min(this.timing.backoffMax, this.timing.backoffMin * 2 ** this.backoff);
    this.backoff = Math.min(this.backoff + 1, 16);
    const delay = Math.round(base * (0.5 + 0.5 * this.clock.random()));
    this._setStatus('waiting');
    this.nextAt = this.clock.now() + delay;
    this.timer = this.clock.setTimeout(() => { this.timer = null; this._connect(); }, delay);
  }
}

