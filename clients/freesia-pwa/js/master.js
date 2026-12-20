// Changing the master secret (draft "Changing the Master Secret"): after a
// leak, after the invite code of the account box was disabled (a move to a
// new account box with a new code), or creating the account box again from
// this device's own copy of the blob when the user has no newer key.
//
// The new secret and every record written in the steps are kept in storage
// until the change is finished, so that an interrupted change goes on after
// a reload. Phases:
//
//   copy    step 2: the current blob, with `rev` 1, goes to the new account box
//   save    step 3: the user saves the new account key
//   close   step 4: the old box gets a last blob with `moved`
//   ask     step 4 got `notfound`: did another device make a new key?
//   delete  step 5: the old box is deleted (the new account is in use already)
//   done | abandoned
//
// Until step 4 succeeds, this device and the user's other devices keep using
// the old account box; what they change meanwhile is carried over to the new
// box before the old one is closed.
//
// FollowUp keeps what a change leaves on the device: the switch to the new
// account, the old chats a continuing account lacks, and after a leak the
// chats to replace.

import { boxKeys, sealText, random } from './crypto.js';
import { parseObject, clone, b64u, bytesEqual } from './json.js';
import { keyText, parseKey } from './keys.js';
import { TRANSIENT } from './box.js';
import { Account, AccountError, describePutError, inviteCode } from './account.js';
import { validBlob, blobText, blobDiff, continuesFrom, missingEntries, readEntry } from './blob.js';

const MASTER_KEY = 'master-change';
const NEXT_KEY = 'account-next';
const CURRENT_KEY = 'account-current'; // the account of a key entered on a stopped device, until it is in use
const OFFER_KEY = 'restore-offer';
const LEAK_KEY = 'leak-checklist';
const MAX_CLOSE_ROUNDS = 5;

export class MasterChange {
  /**
   * ctx.account is the Account in use: the old one until the switch.
   * followUp: the device's FollowUp, which makes the new account the one in use.
   */
  constructor(ctx, state, followUp) {
    this.ctx = ctx;
    this.s = state;
    this.followUp = followUp;
    this.next = null;     // the Account of the new box, once it exists
    this.running = null;
  }

  get db() { return this.ctx.db; }
  get boxes() { return this.ctx.boxes; }

  /**
   * Starts a change from the blob of `old`. reason: 'leak' | 'invite' |
   * 'recreate'. invite: the code for the new box (the blob's code if
   * omitted), written into the blob as `invite`. leaked: the chats are to
   * be replaced once the change is done.
   */
  static async start(ctx, old, { reason = 'leak', invite, leaked = false } = {}, followUp) {
    if (!old || !old.current) throw new AccountError('noblob', 'no account blob to carry over');
    const code = invite ? inviteCode(invite) : old.invite;
    if (!code) throw new AccountError('invite', 'an invite code is needed');
    // step 1: a new master secret, kept until the change is finished
    const secret = random(64);
    const keys = boxKeys(secret);
    const blob = clone(old.current.blob);
    delete blob.moved;
    blob.rev = 1;
    blob.invite = code;
    const state = {
      reason, phase: 'copy', secret, server: old.server, invite: code,
      record: sealText(keys, blobText(blob)),
      carried: old.current.text, // the old blob as last carried over
      rounds: 0, started: ctx.clock.now(), leaked: !!leaked,
    };
    await ctx.db.kvSet(MASTER_KEY, state);
    return new MasterChange(ctx, state, followUp);
  }

  /** The change kept in storage, or null; an interrupted switch to the new account is made. */
  static async load(ctx, followUp) {
    const st = await ctx.db.kvGet(MASTER_KEY);
    if (!st || !st.secret) {
      await ctx.db.kvDel(NEXT_KEY); // left by _forget() when the app was closed in it
      return null;
    }
    const mc = new MasterChange(ctx, st, followUp);
    if (st.phase !== 'copy') {
      const kept = await ctx.db.kvGet(NEXT_KEY);
      // interrupted while the new account moved to its place: it is in use already
      if (kept && ctx.account && bytesEqual(kept.secret, ctx.account.secret)) await ctx.db.kvDel(NEXT_KEY);
      else mc.next = await Account.load(ctx, NEXT_KEY);
    }
    if (st.switched && !st.followed) await mc._followUp(ctx.account);
    // the last blob of the old box is stored, the switch not made yet: the
    // user had confirmed the change (a new box for a stopped account waits for that)
    else if (['save', 'close', 'ask'].includes(st.phase) && st.reason !== 'recreate' && mc.next && ctx.account?.stopped === 'closed') await mc._toDelete(ctx.account, { closedBox: true });
    return mc;
  }

  /** What the UI shows. keyText is the new account key. */
  view() {
    const s = this.s;
    return {
      reason: s.reason, phase: s.phase, invite: s.invite, error: s.error || null,
      keyText: keyText({ kind: 'account', server: s.server, secret: s.secret }),
    };
  }

  /** Whether `text` is the new key this change made. */
  made(text) {
    try { return bytesEqual(parseKey(text).secret, this.s.secret); } catch { return false; }
  }

  get finished() { return this.s.phase === 'done' || this.s.phase === 'abandoned'; }

  async _save() { if (!this.finished) await this.db.kvSet(MASTER_KEY, this.s); }

  _emit() { this.ctx.emit('master-change', this.view()); }

  async _set(phase, extra = {}) {
    if (this.finished) return; // given up meanwhile
    Object.assign(this.s, { phase, error: null }, extra);
    await this._save();
    this._emit();
  }

  /** Runs the steps until the user is needed, the change is finished, or a step must wait. */
  run() {
    if (!this.running) {
      this.running = this._run().finally(() => { this.running = null; });
    }
    return this.running;
  }

  /** Goes on after a reconnection. */
  resume() {
    if (['copy', 'close', 'delete'].includes(this.s.phase)) {
      // nobody waits for this run: a step that must wait shows in view().error,
      // anything else is reported
      this.run().catch((e) => this.ctx.emit('error', { code: e?.code || 'internal', message: `changing the account key: ${e && e.message || e}` }));
    }
  }

  async _run() {
    for (;;) {
      let r;
      switch (this.s.phase) {
        case 'copy': r = await this._copy(); break;
        case 'close': r = await this._close(); break;
        case 'delete': r = await this._delete(); break;
        default: return this.view();
      }
      if (r) return r;
    }
  }

  async _wait(code) {
    this.s.error = code;
    await this._save();
    this._emit();
    return this.view();
  }

  // ---- step 2 ---------------------------------------------------------

  async _copy() {
    const s = this.s;
    const keys = boxKeys(s.secret);
    const res = await this.boxes.put({ keys, server: s.server }, s.record, { invite: s.invite, expect: 0 });
    if (this.finished) return this._leftover(keys);
    // `conflict`: an earlier attempt stored it, since nobody else knows the new secret
    if (res.err && res.err !== 'conflict') {
      // A new box for a stopped account is refused because of the code:
      // the user enters another one, waiting would not help.
      const code = res.err === 'refused' && s.reason === 'recreate';
      if (TRANSIENT.has(res.err) && !code) return this._wait(res.err);
      // `limit`, `invite` and the like change nothing: the old box stays in use
      await this._forget();
      throw new AccountError(res.err, describePutError(res.err));
    }
    const f = await Account.follow(this.ctx, { secret: s.secret, server: s.server, kvKey: NEXT_KEY });
    if (this.finished) {
      f.acc?.dispose();
      await this.db.kvDel(NEXT_KEY);
      return this._leftover(keys);
    }
    if (f.err) {
      if (TRANSIENT.has(f.err)) return this._wait(f.err);
      await this._forget();
      throw new AccountError(f.err, 'the new account box could not be read');
    }
    this.next = f.acc;
    await this._set('save');
    return null;
  }

  /** Given up while step 2 was on its way: it may have made the new box again. */
  async _leftover(keys) {
    await this.boxes.del(keys, this.s.server).catch(() => {});
    return this.view();
  }

  // ---- step 3 ---------------------------------------------------------

  /** The user has saved the new key: go on with step 4 (or finish, for 'recreate'). */
  async confirmSaved() {
    if (this.s.phase !== 'save') return this.view();
    if (this.s.reason === 'recreate') {
      // there is no old box to close: the new account is in use from now on
      await this._switch(this.ctx.account);
      await this._finish();
      return this.view();
    }
    await this._set('close');
    return this.run();
  }

  // ---- step 4 ---------------------------------------------------------

  async _close() {
    const s = this.s;
    const old = this.ctx.account;
    if (!old || !this.next) return this._wait('noaccount');
    const stopped = this._afterStop(old);
    if (stopped) return stopped;
    let release;
    old.hold = new Promise((r) => { release = r; });
    try {
      // the device's own changes in flight are stored, or not, before the
      // box is closed; only the waiting matters here, the flush reports
      // its own failures
      if (old.flushing) await old.flushing.catch(() => {});
      const sr = await this.boxes.sync(old.box);
      const again = this._afterStop(old);
      if (again) return again;
      if (sr !== 'ok') return this._wait(sr);
      // the old box is the only one until the new one has shown that it is
      // there and takes changes
      await this._carryOver(old);
      const ready = await this._nextReady();
      if (ready.err && TRANSIENT.has(ready.err)) return this._wait(ready.err);
      if (ready.err) {
        // waiting would not help: the user may try again, or cancel
        await this._set('save');
        throw new AccountError(ready.err, 'the new account box cannot be used');
      }
      // the last blob of the old box: one more `rev`, and `moved`
      const blob = clone(old.current.blob);
      blob.rev = old.current.rev + 1;
      blob.moved = true;
      const record = sealText(old.keys, blobText(blob));
      old.ownMoved.add(b64u(record));
      await old.save();
      const res = await this.boxes.put(old.box, record, { expect: old.box.cursor });
      if (res.ok) return await this._toDelete(old, { closedBox: true });
      switch (res.err) {
        case 'conflict': {
          // read the newer records: our own `moved`, another device's, or other changes
          const r = await this.boxes.sync(old.box);
          if (old.stopped === 'closed') return await this._toDelete(old, { closedBox: true });
          const st = this._afterStop(old);
          if (st) return st;
          if (r !== 'ok') return this._wait(r);
          s.rounds = (s.rounds || 0) + 1;
          // it keeps failing (whoever holds the old secret may keep writing): delete the box
          if (s.rounds >= MAX_CLOSE_ROUNDS) return await this._toDelete(old);
          await this._save();
          return null; // try step 4 again
        }
        case 'notfound':
          await this._set('ask');
          return this.view();
        default:
          if (TRANSIENT.has(res.err)) return this._wait(res.err);
          // `invite` (the old code was disabled), `limit` and the like: go on with step 5
          return await this._toDelete(old);
      }
    } finally {
      // once switched, changes go to the new account (old.successor)
      if (!s.switched) old.hold = null;
      release();
    }
  }

  /** Queues for the new box what changed in the old one since the blob last carried over. */
  async _carryOver(old) {
    if (!this.next || !old.current || old.current.text === this.s.carried) return;
    const carried = validBlob(parseObject(this.s.carried));
    const diff = carried ? blobDiff(carried, old.current.blob) : [];
    this.s.carried = old.current.text;
    if (!diff.length) return;
    this.next.changes.push(...diff);
    await this.next.save();
    await this._save();
  }

  /** Whether the new box is there and up to date: {ok: true} or {err}. */
  async _nextReady() {
    const { next } = this;
    const r = next.stopped ? 'gone' : await this.boxes.sync(next.box);
    if (!next.stopped && r !== 'ok') return { err: r };
    const f = next.stopped ? {} : await next.flush();
    if (next.stopped) return { err: next.stopped === 'refused' ? 'refused' : 'next-gone' };
    return f;
  }

  /** Goes on with step 5: the new account is in use from now on. */
  async _toDelete(old, extra) {
    await this._carryOver(old); // the old box may have gone before step 4 could
    await this._switch(old, { phase: 'delete', ...extra });
    return null;
  }

  /** What to do when the old account has stopped; null if it has not. */
  _afterStop(old) {
    switch (old.stopped) {
      case null: case undefined: return null;
      case 'closed':
        // our own `moved` is stored already
        return this._toDelete(old, { closedBox: true });
      case 'moved':
        // another device closed the box first: delete the new box, forget the secret
        return this.abandon().then(() => this.view());
      default:
        // deleted, created again or refused: perhaps another device finished a change
        return this._set('ask').then(() => this.view());
    }
  }

  /**
   * The answer to "has another device made a new key?" after a `notfound`
   * in step 4: yes abandons this change, no goes on with step 5.
   */
  async answer(anotherDevice) {
    if (this.s.phase !== 'ask') return this.view();
    const old = this.ctx.account;
    if (anotherDevice) {
      await this.abandon();
      if (old && !old.stopped) old.stop('gone');
      return this.view();
    }
    await this._toDelete(old);
    return this.run();
  }

  // ---- step 5 ---------------------------------------------------------

  async _delete() {
    const s = this.s;
    // a switch that a failed write interrupted; the old box waits for it
    if (!s.followed) await this._followUp(this.ctx.account);
    if (s.old) {
      const f = await this.boxes.del(boxKeys(s.old), s.server);
      if (f.t === 'err' && f.code !== 'notfound') {
        if (TRANSIENT.has(f.code)) return this._wait(f.code);
        this.ctx.emit('warning', { code: 'old-account-remains', message: 'the old account box could not be deleted' });
      }
    }
    await this._finish();
    return this.view();
  }

  // ---- switching, finishing, abandoning ---------------------------------

  /**
   * Makes the new account the one in use; the old one's unstored changes go
   * with it. One write decides it, the new phase included: stopped before
   * it, the device still uses the old account; after it, load() goes on.
   */
  async _switch(old, extra = {}) {
    const { s } = this;
    if (s.switched) {
      if (!s.followed) await this._followUp(old);
      return;
    }
    const before = { ...s };
    Object.assign(s, { error: null, switched: true }, extra);
    if (old) s.old = old.secret; // kept until the old box is deleted
    try {
      await this._save();
    } catch (e) {
      // not switched, then: the step is made again
      for (const k of Object.keys(s)) if (!(k in before)) delete s[k];
      Object.assign(s, before);
      throw e;
    }
    this._emit();
    await this._followUp(old);
  }

  /** What follows the switch, again after an interruption. */
  async _followUp(old) {
    await this.followUp.switchTo(this.next || old, old, this.s);
    this.s.followed = true;
    await this._save();
  }

  async _finish() {
    this.s.phase = 'done';
    await this.db.kvDel(MASTER_KEY);
    this._emit();
  }

  /** Finishes without deleting the old account box, which the server does not let this device do. */
  async leaveOld() {
    this.ctx.emit('warning', { code: 'old-account-remains', message: 'the old account box could not be deleted' });
    await this._finish();
  }

  async _forget() {
    this.s.phase = 'abandoned'; // at once: no step goes on or writes the state again
    this.next?.dispose();
    this.next = null;
    // in this order: the change without its new account could never go on
    await this.db.kvDel(MASTER_KEY);
    await this.db.kvDel(NEXT_KEY);
  }

  /**
   * Gives the change up because the user says so. Not once step 4 has
   * begun: the record that closes the old box may be on its way, and
   * without the new box nothing would be left of the account.
   */
  async cancel() {
    const closed = this.ctx.account?.stopped === 'closed'; // an earlier try of step 4 got through
    if (closed || !['copy', 'save', 'ask'].includes(this.s.phase)) throw new AccountError('busy', 'the old account box is being closed');
    await this.abandon();
  }

  /**
   * Gives the change up before the old box is closed: deletes the new box
   * and forgets the new secret. No step 4 may be running.
   */
  async abandon() {
    if (this.s.switched) throw new AccountError('switched', 'the new account is in use already');
    const keys = boxKeys(this.s.secret);
    // Forgotten first: a page closed in between must not go on with a change
    // whose new box is gone, and delete the old one as well. The deletion is
    // best effort: a box left behind holds only an unreadable copy of the
    // blob (del reports a refusal in its result).
    await this._forget();
    this._emit();
    await this.boxes.del(keys, this.s.server).catch(() => {});
  }
}

/**
 * What a change of the master secret leaves on this device: the switch to
 * the account that continues the old one, the old chats that account
 * lacks, offered back only with the user's consent, and after a leak the
 * chats to replace (draft "Changing the Master Secret").
 */
export class FollowUp {
  constructor(ctx) {
    this.ctx = ctx;
    this.offer = []; // entries of the previous account's blob the new one lacks (JSON texts)
    // {since, deleted}: chats made before this time are to be replaced;
    // deleted: only those deleted with the account's invite code
    this.leak = null;
  }

  async load() {
    this.offer = (await this.ctx.db.kvGet(OFFER_KEY)) || [];
    this.leak = (await this.ctx.db.kvGet(LEAK_KEY)) || null;
  }

  /**
   * Makes `next` the account in use on this device; the unstored changes of
   * `old` go with it. The local chats and their history stay. `change`: the
   * state of the change of the master secret that made `next`, if any.
   * Run again after an interruption it may find `next` in use already.
   */
  async switchTo(next, old, change) {
    const ctx = this.ctx;
    if (old && old !== next) {
      next.changes.push(...old.changes);
      old.changes = [];
      old.successor = next;
      old.dispose();
    }
    await next.rekey('account');
    ctx.account = next;
    next.onChange(() => ctx.chats.reconcile());
    // After a leak, every chat is replaced. After a new account box made
    // because the old one was deleted, so are the chats and groups deleted
    // with it, the user's own: the invite code that made them was deleted
    // (plan, section 2, "A leaked invite code").
    // A second change before the list was closed widens it: the chats made
    // since the first one are listed too, and after any leak every chat.
    if (change && (change.leaked || change.reason === 'recreate') && this.leak?.since !== change.started) {
      // a list kept by version 83 or older has no `deleted`: it was a leak's
      this.leak = { since: change.started, deleted: !change.leaked && (this.leak ? !!this.leak.deleted : true) };
      await ctx.db.kvSet(LEAK_KEY, this.leak);
    }
    await ctx.chats.accountSwitched();
    next.kick();
    ctx.emit('account', { state: 'changed' });
  }

  /**
   * Signs in to the account that continues the stopped one in use: its
   * blob holds an entry with the `secret` and `me` of an entry in this
   * device's last blob. Then this device's unstored changes are applied to
   * it, and restoreOffer() lists the old entries it lacks. Otherwise
   * nothing changes and {continues: false} is returned. `giveUp` runs once
   * the key has proved right: it ends a change waiting on this device,
   * which a mistyped key must not do.
   */
  async continueAccount(keyText, giveUp = async () => {}) {
    const ctx = this.ctx;
    const prev = ctx.account;
    if (!prev || !prev.stopped) throw new AccountError('not-stopped', 'the account is in use');
    const next = await Account.signIn(ctx, keyText, { kvKey: CURRENT_KEY });
    if (!prev.current || !continuesFrom(prev.current.blob, next.current.blob)) {
      next.dispose();
      await ctx.db.kvDel(CURRENT_KEY);
      return { continues: false };
    }
    await giveUp();
    // entries the device would add back need the user's consent: not reapplied silently
    prev.changes = prev.changes.filter((c) => c.op !== 'restore');
    this.offer = missingEntries(prev.current.blob, next.current.blob);
    if (this.offer.length) await ctx.db.kvSet(OFFER_KEY, this.offer);
    await this.switchTo(next, prev, null);
    return { continues: true, restore: this.restoreOffer() };
  }

  /** Entries of the previous blob that the account in use lacks: [{secret, kind, title, left}]. */
  restoreOffer() {
    const listed = new Set((this.ctx.account?.entries() || []).map((e) => e.secretText));
    return this.offer.map((text) => {
      const o = parseObject(text);
      const e = o ? readEntry(o) : null;
      return {
        secret: o?.secret, kind: e?.kind ?? (typeof o?.kind === 'string' ? o.kind : null),
        title: e?.title ?? (typeof o?.title === 'string' ? o.title : ''), left: !!e?.left,
      };
    }).filter((x) => x.secret && !listed.has(x.secret));
  }

  /** Adds the chosen entries of restoreOffer() back, unchanged; the offer ends. */
  async restoreEntries(secrets) {
    const want = new Set(secrets);
    for (const text of this.offer) {
      const o = parseObject(text);
      if (!o || !want.has(o.secret)) continue;
      const r = await this.ctx.account.change({ op: 'restore', entry: text });
      if (r.err) throw new AccountError(r.err, 'the chat could not be added back');
    }
    await this.dismissRestore();
    await this.ctx.chats.reconcile();
  }

  async dismissRestore() {
    this.offer = [];
    await this.ctx.db.kvDel(OFFER_KEY);
  }

  /**
   * After a change because of a leak, the chats made before it; after a
   * new account box made because the old one was deleted (`deleted`),
   * only the chats deleted on the server, and of groups only the user's
   * own. null, or {deleted, direct: [{chatId, title, done, state, deleted,
   * archive}], groups: [...]} with state 'todo', 'replaced', 'hidden',
   * 'recreated', 'left' or 'deleted'; archive: the id of the archive that
   * holds a deleted chat's history.
   */
  leakChecklist() {
    if (!this.leak) return null;
    const code = !!this.leak.deleted;
    const direct = [];
    const groups = [];
    for (const c of this.ctx.chats.list()) {
      if (c.pending || (c.created || 0) >= this.leak.since) continue;
      if (code && !c.deleted) continue;
      const title = c.title || c.peerName || '';
      if (c.kind === 'direct') {
        const state = c.left ? 'hidden' : c.replaced ? 'replaced' : 'todo';
        direct.push({ chatId: c.id, title, state, done: state !== 'todo', deleted: c.deleted, archive: c.archive });
      } else {
        if (code && !c.owner) continue;
        const state = c.closed ? 'recreated' : c.left ? 'left' : c.deleted && !code ? 'deleted' : 'todo';
        groups.push({ chatId: c.id, title, state, done: state !== 'todo', archive: c.archive });
      }
    }
    return { deleted: code, direct, groups };
  }

  async dismissLeakChecklist() {
    this.leak = null;
    await this.ctx.db.kvDel(LEAK_KEY);
  }
}
