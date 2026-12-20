// An in-memory Freesia server for tests, written from the draft's server
// rules, with a WebSocket class that the client can use in place of the
// real one. It uses JSON.parse and its own base64url code, not the
// client's modules, so that it checks the client from the outside.

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const b64ok = (s, len) => typeof s === 'string' && /^[A-Za-z0-9_-]*$/.test(s) && Math.floor(s.length * 3 / 4) === len && s.length % 4 !== 1;
const isInt = (v) => Number.isSafeInteger(v) && v >= 0;

function normalise(code) {
  if (typeof code !== 'string') return null;
  let s = code.replace(/[- \t\r\n]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{20}$/.test(s) ? s : null;
}

export function randomInvite() {
  const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let s = '';
  for (let i = 0; i < 20; i++) s += A[Math.floor(Math.random() * 32)];
  return s.match(/.{5}/g).join('-');
}

const tick = (f) => setTimeout(f, 0);

export class FakeServer {
  constructor({ invites = [], url = 'ws://127.0.0.1:9/testpath', maxRecord = 1048576, vapid = null } = {}) {
    this.url = url;
    this.vapid = vapid; // the VAPID key sent in hi (push on), or null (push off)
    this.invites = new Set(invites.map(normalise));
    this.full = new Set();  // normalised codes whose box quota is used up: creating a box is refused with limit
    this.boxes = new Map();
    this.conns = new Set();
    this.maxRecord = maxRecord;
    this.version = 1;       // the protocol version sent in hi
    this.log = [];
    this.down = false;      // refuse WebSocket connections (network down)
    this.refuseFirst = false; // close every connection at its first request, before hi
    this.refusals = [];     // first requests that were not accepted
    // test hooks: beforeRequest(conn, header, record) -> 'drop' to ignore a request;
    // send(conn, header) -> false to drop a frame the server would send
    this.hooks = {};
    const server = this;
    this.WebSocket = class FakeWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.binaryType = 'blob';
        this.onopen = this.onmessage = this.onclose = this.onerror = null;
        this._conn = null;
        tick(() => {
          if (server.down || url !== server.url) {
            this.readyState = 3;
            this.onerror?.({});
            this.onclose?.({ code: 1006, reason: '' });
            return;
          }
          this.readyState = 1;
          this._conn = server._open(this);
          this.onopen?.({});
        });
      }
      send(data) {
        if (this.readyState !== 1) return;
        const copy = typeof data === 'string' ? data : new Uint8Array(data).slice();
        tick(() => this._conn && server._receive(this._conn, copy));
      }
      close(code = 1000) {
        if (this.readyState >= 2) return;
        this.readyState = 2;
        tick(() => this._conn && server._close(this._conn, code));
      }
    };
  }

  addInvite(code) { this.invites.add(normalise(code)); }
  removeInvite(code) { this.invites.delete(normalise(code)); }

  /** Closes every connection, as a network failure would. */
  dropAll(code = 1006) { for (const c of [...this.conns]) this._close(c, code); }

  _open(ws) {
    const conn = { ws, accepted: false, subs: new Set(), here: false, open: true };
    this.conns.add(conn);
    return conn;
  }

  _close(conn, code) {
    if (!conn.open) return;
    conn.open = false;
    this.conns.delete(conn);
    conn.ws.readyState = 3;
    conn.ws._conn = null;
    tick(() => conn.ws.onclose?.({ code, reason: '' }));
  }

  _sendText(conn, obj) {
    if (!conn.open) return;
    if (this.hooks.send?.(conn, obj) === false) return;
    const text = JSON.stringify(obj);
    tick(() => conn.open && conn.ws.onmessage?.({ data: text }));
  }

  _sendBinary(conn, header, record) {
    if (!conn.open) return;
    if (this.hooks.send?.(conn, header) === false) return;
    const h = new TextEncoder().encode(JSON.stringify(header));
    const f = new Uint8Array(2 + h.length + record.length);
    f[0] = h.length >> 8; f[1] = h.length & 255; f.set(h, 2); f.set(record, 2 + h.length);
    const data = conn.ws.binaryType === 'arraybuffer' ? f.buffer : f;
    tick(() => conn.open && conn.ws.onmessage?.({ data }));
  }

  _receive(conn, data) {
    let header, record = null;
    try {
      if (typeof data === 'string') header = JSON.parse(data);
      else {
        const L = (data[0] << 8) | data[1];
        if (data.length < 3 || L === 0 || L > data.length - 2) throw new Error('malformed');
        header = JSON.parse(new TextDecoder().decode(data.subarray(2, 2 + L)));
        record = data.slice(2 + L);
      }
    } catch {
      return this._close(conn, 1008);
    }
    if (typeof header !== 'object' || header === null || Array.isArray(header)) return this._close(conn, 1008);
    if (!conn.accepted) {
      if (this.refuseFirst || !this._acceptable(header, record)) {
        this.refusals.push(header); // a real server counts these against the address
        return this._close(conn, 1008);
      }
      conn.accepted = true;
      this._sendText(conn, { t: 'hi', v: this.version, max_record: this.maxRecord, ...(this.vapid ? { vapid: this.vapid } : {}) });
    } else if (!(Number.isSafeInteger(header.n) && header.n >= 1)) {
      return this._close(conn, 1008);
    }
    this.log.push({ header, record });
    if (this.hooks.beforeRequest?.(conn, header, record) === 'drop') return;
    this._handle(conn, header, record);
  }

  _validate(h, record) {
    // returns an error code or null
    if (!(Number.isSafeInteger(h.n) && h.n >= 1)) return 'bad';
    const t = h.t;
    if (t === 'put' && record === null) return 'bad';
    if (t !== 'put' && record !== null) return 'bad';
    if (['put', 'get', 'del', 'push'].includes(t)) {
      if (!b64ok(h.box, 32) || !b64ok(h.token, 32)) return 'bad';
    }
    if (t === 'put') {
      if (record.length === 0) return 'bad';
      if (h.expect !== undefined && !isInt(h.expect)) return 'bad';
      if (h.owner !== undefined && !b64ok(h.owner, 32)) return 'bad';
      if (h.invite !== undefined && typeof h.invite !== 'string') return 'bad';
      if (record.length > this.maxRecord) return 'toolarge';
    } else if (t === 'get') {
      if (h.after !== undefined && !isInt(h.after)) return 'bad';
      if (h.limit !== undefined && !(isInt(h.limit) && h.limit >= 1)) return 'bad';
      if (h.live !== undefined && typeof h.live !== 'boolean') return 'bad';
    } else if (t === 'del') {
      if (h.upto !== undefined && !(isInt(h.upto) && h.upto >= 1)) return 'bad';
      if (h.owner !== undefined && !b64ok(h.owner, 32)) return 'bad';
    } else if (t === 'push') {
      if (typeof h.endpoint !== 'string') return 'bad';
    } else if (t === 'here') {
      if (typeof h.endpoint !== 'string') return 'bad';
    } else {
      return 'bad';
    }
    return null;
  }

  _acceptable(h, record) {
    if (!['get', 'put', 'del', 'push'].includes(h.t)) return false;
    if (!(Number.isSafeInteger(h.v) && h.v >= 1)) return false;
    if (this._validate(h, record) !== null) return false;
    const box = this.boxes.get(h.box);
    if (box) return box.token === h.token;
    return h.t === 'put' && this.invites.has(normalise(h.invite));
  }

  _handle(conn, h, record) {
    const err = (code) => this._sendText(conn, { t: 'err', n: h.n, code });
    const v = this._validate(h, record);
    if (v) return err(v);
    const box = this.boxes.get(h.box);
    switch (h.t) {
      case 'put': {
        if (box) {
          if (box.token !== h.token) return err('denied');
          if (!this.invites.has(box.invite)) return err('invite');
          if (h.expect !== undefined && h.expect !== box.head) return err('conflict');
          return this._store(conn, h, box, record);
        }
        if (h.invite === undefined) return err('notfound');
        const code = normalise(h.invite);
        if (!this.invites.has(code)) return err('invite');
        if (this.full.has(code)) return err('limit');
        if (h.expect !== undefined && h.expect !== 0) return err('conflict');
        const nb = { id: h.box, token: h.token, owner: h.owner || null, invite: code,
          gen: 1 + Math.floor(Math.random() * 2 ** 52), head: 0, records: [], subs: new Set() };
        this.boxes.set(h.box, nb);
        return this._store(conn, h, nb, record);
      }
      case 'get': {
        if (!box) return err('notfound');
        if (box.token !== h.token) return err('denied');
        const after = h.after || 0;
        const limit = h.limit || 100;
        const recs = box.records.filter((r) => r.seq > after);
        const send = recs.slice(0, limit);
        for (const r of send) this._sendBinary(conn, { t: 'rec', n: h.n, box: box.id, seq: r.seq, ts: r.ts }, r.bytes);
        this._sendText(conn, { t: 'end', n: h.n, head: box.head, more: recs.length > send.length, gen: box.gen });
        if (h.live) { box.subs.add(conn); conn.subs.add(box.id); }
        return;
      }
      case 'del': {
        if (!box) return err('notfound');
        if (box.token !== h.token) return err('denied');
        if (box.owner && box.owner !== h.owner) return err('denied');
        if (h.upto !== undefined) {
          if (h.upto > box.head) return err('bad');
          box.records = box.records.filter((r) => r.seq > h.upto);
          return this._sendText(conn, { t: 'ok', n: h.n });
        }
        this.boxes.delete(h.box);
        for (const c of box.subs) this._sendText(c, { t: 'gone', box: box.id });
        return this._sendText(conn, { t: 'ok', n: h.n });
      }
      case 'push': {
        if (!box) return err('notfound');
        if (box.token !== h.token) return err('denied');
        return this._sendText(conn, { t: 'ok', n: h.n });
      }
      case 'here': {
        if (conn.here) return err('bad');
        conn.here = true;
        return this._sendText(conn, { t: 'ok', n: h.n });
      }
    }
  }

  _store(conn, h, box, record) {
    const seq = ++box.head;
    const r = { seq, ts: Date.now(), bytes: record };
    box.records.push(r);
    this._sendText(conn, { t: 'ok', n: h.n, seq, gen: box.gen });
    for (const c of box.subs) {
      if (c !== conn && c.open) this._sendBinary(c, { t: 'rec', box: box.id, seq, ts: r.ts }, record);
    }
  }

  /** Uses up (or frees) the box quota of a code: creating a box with it is refused with limit. */
  setFull(code, full = true) {
    if (full) this.full.add(normalise(code)); else this.full.delete(normalise(code));
  }

  /**
   * Acts out a server restored from a backup taken when box `id` had head
   * `upto`, then raised as `freesia restored 1` does: the later records
   * are lost and the head goes up by 2^32.
   */
  restoreBackup(id, upto) {
    const box = this.boxes.get(id);
    box.records = box.records.filter((r) => r.seq <= upto);
    box.head = upto + 2 ** 32;
  }

  /** Deletes an invite code with every box made with it, as the operator does (draft "Invite Codes"). */
  deleteInvite(code) {
    const c = normalise(code);
    this.invites.delete(c);
    for (const box of [...this.boxes.values()]) if (box.invite === c) this.deleteBox(box.id);
  }

  /** Deletes a box as the operator or another client would. */
  deleteBox(id) {
    const box = this.boxes.get(id);
    if (!box) return;
    this.boxes.delete(id);
    for (const c of box.subs) this._sendText(c, { t: 'gone', box: id });
  }
}

export { ALPHA };
