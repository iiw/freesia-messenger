// The account: master secret, the blob and its updates (draft section
// "Accounts").
//
// The blob is kept as parsed JSON with every member, known or not, so that
// a rewrite carries over everything this version does not understand.
// Changes are kept (in storage) until the record holding them is stored,
// and are reapplied to the newest blob after a conflict, never merged as
// whole lists.

import { boxKeys, sealText, openPadded, random, recordLength, MAX_RECORD, displayInvite } from './crypto.js';
import { parseObject, stringify, cleanText, clone, obj, isObject, isString, member, b64u, utf8, fromUtf8 } from './json.js';
import { isValidAddress, keyText, parseKey, KeyError } from './keys.js';
import { RetryTimer } from './wire.js';
import { TRANSIENT, stored } from './box.js';
import { validBlob, applyChange, blobText, entryText, readEntry, MAX_REV } from './blob.js';


export class AccountError extends Error {
  constructor(code, message) { super(message || code); this.name = 'AccountError'; this.code = code; }
}

export class Account {
  /**
   * ctx: {boxes (BoxManager), db, emit(event, data), clock}
   * Use Account.create, Account.signIn or Account.load.
   */
  constructor(ctx, state) {
    this.ctx = ctx;
    this.kvKey = state.kvKey || 'account'; // the storage key of this state
    this.secret = state.secret;
    this.server = state.server;
    this.keys = boxKeys(this.secret);
    this.current = null;      // {blob, rev, seq, text}
    this.highestRev = state.highestRev || 0;
    this.changes = state.changes || [];
    // null | 'moved' | 'gone' | 'recreated' | 'refused', or 'closed' once
    // this device closed the box itself (a change of the master secret)
    this.stopped = state.stopped || null;
    // Records holding a blob with `moved` that this device wrote (base64url):
    // finding one of them is not another device's change of the master secret.
    this.ownMoved = new Set(state.ownMoved || []);
    this.inviteRefused = false; // the last put was refused with `invite`
    this.leaked = !!state.leaked; // a blob with rev 2^53-1 was found (draft "Blob")
    this.successor = null;      // the Account that continues this one on this device
    this.renamed = false;       // this device stored a new name: its groups are told (chats.js)
    this.hold = null;           // a promise: changes wait for it (the box is being closed)
    this.box = null;
    this.flushing = null;
    this.retry = new RetryTimer(ctx.clock, () => this.kick());
    this.listeners = new Set();
    this.cursor = state.cursor || 0;
    this.gen = state.gen ?? null;
    this.complete = state.complete ?? true;
    if (state.blobText) {
      const b = validBlob(parseObject(state.blobText));
      if (b) this.current = { blob: b, rev: b.rev, seq: state.blobSeq || 0, text: state.blobText };
    }
  }

  get db() { return this.ctx.db; }

  // ---- creation and sign-in ------------------------------------------

  /** Creates an account (draft "Creating an Account"); returns the Account. */
  static async create(ctx, { server, invite, name }) {
    if (!isValidAddress(server)) throw new AccountError('address', 'invalid server address');
    const code = inviteCode(invite);
    const secret = random(64);
    const keys = boxKeys(secret);
    const blob = obj({ v: 1, rev: 1, name: String(name ?? ''), invite: code, chats: [] });
    const text = blobText(blob);
    const record = sealText(keys, text);
    // Keep the new secret before writing, so an interrupted creation can continue.
    await ctx.db.kvSet('account', { secret, server, highestRev: 0, changes: [], creating: true });
    const res = await ctx.boxes.put({ keys, server }, record, { invite: code, expect: 0 });
    if (res.err && res.err !== 'conflict') {
      await ctx.db.kvDel('account');
      throw new AccountError(res.err, describePutError(res.err));
    }
    // `conflict`: an earlier attempt stored the blob; we read it below.
    const acc = new Account(ctx, { secret, server, gen: res.gen ?? null });
    await acc._start();
    if (!acc.current) throw new AccountError('noblob', 'the account box holds no blob');
    await acc.save();
    return acc;
  }

  /** Signs in with an account key (draft "Signing In"). */
  static async signIn(ctx, text, { kvKey } = {}) {
    const key = parseKey(text);
    if (key.kind !== 'account') throw new KeyError('invalid', 'this is not an account key');
    const acc = new Account(ctx, { secret: key.secret, server: key.server, kvKey });
    const r = await acc._start();
    const fail = (code, message) => { acc.dispose(); return new AccountError(code, message); };
    if (r === 'refused') throw fail('refused', 'the server did not accept the key');
    if (r === 'unreachable') throw fail('unreachable', 'the server cannot be reached');
    if (acc.stopped === 'gone' || acc.stopped === 'recreated') throw fail('notfound', 'the account does not exist');
    if (!acc.current) throw fail('noblob', 'no account blob found');
    if (acc.current.blob.moved === true) throw fail('moved', 'this account key was replaced by a new one');
    await acc.save();
    return acc;
  }

  /**
   * Starts following an account box that this device has just created
   * (a change of the master secret); the box holds `blobText` already.
   */
  static async follow(ctx, { secret, server, kvKey }) {
    const acc = new Account(ctx, { secret, server, kvKey });
    const r = await acc._start();
    if (!acc.current) {
      acc.dispose();
      return { err: r === 'ok' ? 'noblob' : r };
    }
    await acc.save();
    return { acc };
  }

  /** Loads the account kept in storage, or returns null. */
  static async load(ctx, kvKey = 'account') {
    const st = await ctx.db.kvGet(kvKey);
    if (!st || !st.secret) return null;
    if (st.creating && !st.blobText) {
      // Creation was interrupted before the user could save the key:
      // nobody can use that account, so start over.
      await ctx.db.kvDel(kvKey);
      return null;
    }
    const acc = new Account(ctx, { ...st, kvKey });
    ctx.boxes.markKnown(acc.server);
    if (!acc.stopped) acc._follow();
    return acc;
  }

  /** Stops following the box without touching the stored state. */
  dispose() {
    if (this.box) this.ctx.boxes.unfollow(this.box);
    this.close();
  }

  /** Moves the stored state to another storage key. */
  async rekey(kvKey) {
    const old = this.kvKey;
    this.kvKey = kvKey;
    try { await this.save(); } catch (e) { this.kvKey = old; throw e; }
    if (old !== kvKey) await this.db.kvDel(old);
  }

  _follow() {
    this.box = this.ctx.boxes.follow({
      keys: this.keys, server: this.server, kind: 'account', cursor: this.cursor, gen: this.gen,
      complete: this.complete, priority: Number.MAX_SAFE_INTEGER, live: true,
      handler: {
        onRecord: (box, r) => this._onRecord(r),
        onCursor: () => this._saveCursor(),
        onGone: (box, reason) => this._onGone(reason),
        onServerLost: () => { this.highestRev = 0; return true; },
        onSynced: () => { this._notify(); this.kick(); },
      },
    });
  }

  async _start() {
    this._follow();
    return this.ctx.boxes.sync(this.box);
  }

  async _saveCursor() {
    this.cursor = this.box.cursor;
    this.gen = this.box.gen;
    this.complete = this.box.complete;
    await this.save();
  }

  /** Keeps this account's state in storage. */
  async save() {
    await this.db.kvSet(this.kvKey, {
      secret: this.secret, server: this.server, highestRev: this.highestRev, changes: this.changes,
      creating: !this.current,
      cursor: this.box ? this.box.cursor : this.cursor, gen: this.box ? this.box.gen : this.gen,
      complete: this.box ? this.box.complete : this.complete,
      blobText: this.current?.text, blobSeq: this.current?.seq,
      stopped: this.stopped, ownMoved: [...this.ownMoved], leaked: this.leaked,
    });
  }

  // ---- reading -------------------------------------------------------

  /** The current blob's entries, checked (see readEntry), in blob order; duplicates dropped. */
  entries() {
    if (!this.current) return [];
    // read once per blob; callers do not change the list
    if (this.entriesOf !== this.current) {
      const seen = new Set();
      this.entryList = [];
      for (const e of this.current.blob.chats) {
        const r = readEntry(e);
        if (!r || seen.has(r.secretText)) continue;
        seen.add(r.secretText);
        if (!r.unknownKind) this.entryList.push(r);
        // a chat of a kind only a newer version knows (draft, "Reader Rules")
        else this.ctx.newerVersion?.();
      }
      this.entriesOf = this.current;
    }
    return this.entryList;
  }

  entryBySecret(secretText) { return this.entries().find((e) => e.secretText === secretText) || null; }

  get name() { return this.current?.blob.name ?? ''; }
  get invite() { return this.current?.blob.invite ?? ''; }

  keyText() { return keyText({ kind: 'account', server: this.server, secret: this.secret }); }

  /** Listeners are called after the current blob changes. */
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  _notify() { for (const fn of this.listeners) { try { fn(this); } catch (e) { console.error(e); } } }

  async _onRecord({ seq, record }) {
    const pt = openPadded(this.keys, record);
    if (!pt) return;
    const text = fromUtf8(pt);
    if (text === null) return;
    const blob = validBlob(parseObject(text));
    if (!blob) return;
    const rev = blob.rev;
    if (rev === MAX_REV && !this.leaked) {
      // kept in storage, so that the user is told even if no screen listens now
      this.leaked = true;
      this.ctx.emit('warning', { code: 'master-leaked', message: 'a blob with the highest possible revision was found: the master secret has leaked' });
    }
    if (blob.moved === true) {
      // the box is closed: no client writes after this blob, whatever its
      // rev (a lower one only means a device had not seen the latest blob)
      if (rev >= this.highestRev) { this.highestRev = rev; this.current = { blob, rev, seq, text }; }
      if (this.ownMoved.has(b64u(record))) this.stop('closed');
      else this.stop('moved');
      return;
    }
    if (rev < this.highestRev) return; // an old version stored again
    this.highestRev = rev;
    const previous = this.current;
    this.current = { blob, rev, seq, text };
    // Never lose a chat: entries of the previous blob that this one lacks come back.
    if (previous && previous.blob !== blob) {
      const have = new Set(blob.chats.filter(isObject).map((e) => member(e, 'secret')));
      for (const e of previous.blob.chats) {
        if (isObject(e) && isString(member(e, 'secret')) && !have.has(e.secret)) {
          this.changes.push({ op: 'restore', entry: stringify(e) });
        }
      }
    }
    await stored(this.save());
    if (this.box?.synced) { this._notify(); this.kick(); }
  }

  _onGone(reason) {
    this.stop(reason === 'recreated' ? 'recreated' : 'gone');
  }

  /**
   * Stops using the account (draft "Changing the Master Secret"): the box
   * was closed, deleted or created again. Unstored changes are kept.
   */
  stop(reason) {
    if (this.stopped) return;
    this.stopped = reason;
    if (this.box) this.ctx.boxes.unfollow(this.box);
    this.retry.cancel();
    this.save().catch((e) => this._storageError(e));
    this.ctx.emit('account', { state: reason });
  }

  /** Follows the box again after the server refused this device ('refused' only). */
  restart() {
    if (this.stopped !== 'refused') return false;
    this.stopped = null;
    this.save().catch((e) => this._storageError(e));
    this._follow();
    return true;
  }

  // ---- updating ------------------------------------------------------

  /**
   * Queues a change of the blob and resolves once a record holding it is
   * stored (or the change turned out to be done already). Resolves with
   * {ok:true} or {err: code}.
   */
  async change(change) {
    if (this.successor) return this.successor.change(change);
    if (this.hold) {
      await this.hold;
      if (this.successor) return this.successor.change(change);
    }
    this.changes.push(change);
    await this.save();
    const r = await this.flush();
    return change.dropped ? { err: 'blobfull' } : r;
  }

  /** Stores the queued changes unless that is under way or cannot be done now. */
  kick() {
    // the flush reports what the server answered itself; a rejection is a storage failure
    if (this.changes.length && !this.flushing && !this.stopped && !this.hold) this.flush().catch((e) => this._storageError(e));
  }

  _storageError(e) {
    this.ctx.emit('error', { code: 'storage', message: `the account state could not be saved: ${e && e.message || e}` });
  }

  /** Stores the queued changes; resolves with {ok: true} or {err}. */
  flush() {
    if (!this.flushing) {
      this.flushing = this._flushLoop().finally(() => { this.flushing = null; });
    } else {
      // join the running flush, then flush again for changes added meanwhile
      this.flushing = this.flushing.then(() => this._flushLoop());
    }
    return this.flushing;
  }

  /**
   * Writes the queued changes as new blob records until none is left
   * (draft "Updating the Blob"): read the box, apply the changes to the
   * latest blob, put it with `expect`, and on `conflict` start again.
   */
  async _flushLoop() {
    for (let round = 0; this.changes.length > 0; round++) {
      if (this.stopped) return { err: this.stopped };
      if (!this.current) {
        const r = await this.ctx.boxes.sync(this.box);
        if (!this.current) return { err: r === 'ok' ? 'noblob' : r };
      }
      const base = this.current;
      const blob = clone(base.blob);
      const applied = [];
      let lastText = blobText(blob);
      for (const ch of this.changes) {
        const trial = clone(blob);
        if (!applyChange(trial, ch)) { applied.push(ch); continue; } // already done
        trial.rev = base.rev + 1;
        const t = blobText(trial);
        if (recordLength(utf8(t).length) > MAX_RECORD) {
          this.ctx.emit('error', { code: 'toolarge', message: 'the account blob would be too large to store; a change was dropped' });
          ch.dropped = true; // change() answers its caller with an error
          applied.push(ch);
          continue;
        }
        applyChange(blob, ch);
        applied.push(ch);
        lastText = t;
      }
      const changed = this.changes.filter((c) => applied.includes(c));
      if (lastText === blobText(base.blob) || base.rev + 1 >= MAX_REV) {
        // nothing to write: every change is in the blob already
        this.changes = this.changes.filter((c) => !changed.includes(c));
        await this.save();
        if (base.rev + 1 >= MAX_REV) return { err: 'rev' };
        continue;
      }
      blob.rev = base.rev + 1;
      const text = blobText(blob);
      const record = sealText(this.keys, text);
      const res = await this.ctx.boxes.put(this.box, record, { expect: this.box.cursor });
      if (res.ok) {
        this.inviteRefused = false;
        // before the listeners hear of the new blob
        if (changed.some((c) => c.op === 'profile' && c.name !== undefined)) this.renamed = true;
        await this.ctx.boxes.settle(this.box);
        this.changes = this.changes.filter((c) => !changed.includes(c));
        await this.save();
        if (res.seq > 1 && !res.detected) {
          // older versions count against the quota; best effort: the next
          // stored blob deletes everything below it again
          this.ctx.boxes.del(this.keys, this.server, { upto: res.seq - 1 }).catch(() => {});
        }
        continue;
      }
      switch (res.err) {
        case 'conflict': {
          const r = await this.ctx.boxes.sync(this.box);
          if (r !== 'ok') return { err: r };
          if (this.current && this.current.text === text) {
            this.changes = this.changes.filter((c) => !changed.includes(c));
            await this.save();
          }
          continue; // reapply to the new current blob
        }
        case 'limit':
          this.ctx.emit('warning', { code: 'limit', message: 'the server is out of space for this account' });
          this.retry.arm();
          return { err: 'limit' };
        case 'invite':
          // draft "Changing the Master Secret": the UI asks whether another
          // device made a new key, else moves the account with a new code
          this.inviteRefused = true;
          this.ctx.emit('warning', { code: 'account-invite', message: 'the invite code of the account box is disabled' });
          this.retry.arm();
          return { err: 'invite' };
        case 'notfound':
          // a blob that arrived before may tell why (`moved`)
          await this.ctx.boxes.settle(this.box);
          this.stop('gone');
          return { err: 'notfound' };
        default:
          if (TRANSIENT.has(res.err)) return { err: res.err };
          this.ctx.emit('error', { code: res.err, message: 'the account blob could not be stored' });
          this.changes = this.changes.filter((c) => !changed.includes(c));
          await this.save();
          return { err: res.err };
      }
    }
    return { ok: true };
  }

  /** Called by the client after a reconnection. */
  resume() {
    this.retry.cancel();
    this.kick();
  }

  // convenience changes ------------------------------------------------

  setName(name) { return this.change({ op: 'profile', name: cleanText(String(name)) }); }
  setInvite(code) { return this.change({ op: 'profile', invite: inviteCode(code) }); }
  addEntry(fields) { return this.change({ op: 'add', entry: entryText(fields) }); }

  /**
   * Whether the blob, with the changes queued and an entry of `fields`,
   * still fits one record, with the entries of `coming` (chats being made
   * or joined) too. A chat is checked before its boxes are made:
   * a change that does not fit is dropped, and the chat would live on
   * this device only, unknown to the others (review 18; the console
   * client refuses it the same way).
   */
  takes(fields, coming = []) {
    if (!this.current) return true;
    const blob = clone(this.current.blob);
    for (const ch of this.changes) applyChange(blob, ch);
    for (const f of [...coming, fields]) applyChange(blob, { op: 'add', entry: entryText(f) });
    blob.rev = this.current.rev + 1;
    return recordLength(utf8(blobText(blob)).length) <= MAX_RECORD;
  }
  patchEntry(secretText, set, unset) { return this.change({ op: 'patch', secret: secretText, set, unset }); }

  close() { this.retry.close(); }
}

/** The displayed form of an invite code; throws AccountError `invite` for a value that is no code. */
export function inviteCode(code) {
  const s = displayInvite(code);
  if (s === null) throw new AccountError('invite', 'not an invite code');
  return s;
}

export function describePutError(code) {
  switch (code) {
    case 'refused': return 'the server did not accept the address, the invite code or the key';
    case 'unreachable': return 'the server cannot be reached';
    case 'invite': return 'code not accepted';
    case 'limit': return 'the server is out of space';
    default: return 'the server refused the request (' + code + ')';
  }
}
