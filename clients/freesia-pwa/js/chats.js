// Chats: direct chats and groups (draft sections "Chats and Messages" and
// "Groups"): creating and joining, the send queue, receiving with
// duplicate removal, the third-participant warning, hiding, leaving,
// deleting, renaming a contact, authorship checks, read marks, search,
// answers (replies, quotes and reactions; what they refer to is found in
// answers.js) and each chat's pictures (js/avatar.js). Invitations are in
// invitations.js.
//
// Every chat has a record in the `chats` store keyed by the base64url id of
// its messages box. Fields mirrored from the blob entry: kind, secret,
// server, me, title, via, created, gen, left, replaces, owner, self. Local
// fields: state, cursor, complete, peerName, peers, ownHello, lastSeq,
// lastTs, lastOwnTs (the server time of the user's newest own record),
// preview, unread, reacted (the unread reactions, see _reacted), answersTo
// (the cursor up to which the box was read by a version that knows answers,
// see _readAnswers), caughtUp (this device has read the box up to its head
// once), group (GroupState as JSON), taggedAll, continuedBy, pending (an
// interrupted creation).

import {
  boxKeys, filesSecret, ownerToken, replacesValue, random, seal, sealText, openPadded, authKey, recordLength, MAX_RECORD,
} from './crypto.js';
import {
  parseObject, stringify, cleanText, isObject, isString, member, b64u, unb64u, utf8, fromUtf8,
} from './json.js';
import { parseKey, keyText, sameServer, serverId, KeyError } from './keys.js';
import { GroupState, makeAuth, groupRecordText, whomToTag, lookAlikes } from './groups.js';
import {
  validMessage, validBody, isKnownType, buildMessage, messageFields, isShown, isNews, previewOf, pick, FILE_ORDER, SHOWN_TYPES,
  ANSWER_TYPES, ANSWERABLE, copyOf, shortCopy, parseOriginal, holdsFragment, counts, cutTitle, cutChars, MAX_TITLE, MAX_GROUP_TITLE, MAX_TEXT,
} from './messages.js';
import { Originals, Standing } from './answers.js';
import { qualify } from './emoji.js';
import { describePutError } from './account.js';
import { messagesOf } from './db.js';
import { MAX_TIME } from './archives.js';
import { inviteToGroup } from './invitations.js';
import { RetryTimer, sleep } from './wire.js';
import { TRANSIENT, stored } from './box.js';
import { chatPicture, memberPicture } from './avatar.js';


// The longest address of a server this client adds a chat on: no real one
// comes near. Together with the titles, which are cut, it keeps what
// others chose from filling the account blob (one record), after which no
// change of the account would fit.
const MAX_ADDRESS = 2048;

// The most senders a direct chat's record lists: two already mean that
// someone else knows its key, and the list is stored with every message.
const MAX_PEERS = 100;

/** A time as the interface can show it: the protocol allows later ones than a Date holds. */
const shownTime = (ms) => (ms > MAX_TIME ? MAX_TIME : ms);

/** The messages eraseMessages() keeps. */
const STRUCTURE = new Set(['hello', 'leave', 'meta', 'invite']);

/** The fields of a chat's record that a received message changes, besides `group`. */
const RECEIVED = ['ownHello', 'peers', 'peerName', 'lastOwnTs', 'lastSeq', 'lastTs', 'preview', 'unread', 'reacted'];

/** The most unread reactions a chat's record lists: the feed leads to the newest of them. */
const MAX_REACTED = 100;

/**
 * Whether the other side of a direct chat has written its hello. Its name
 * may be empty, so only a missing name says that nobody has joined.
 */
const hasJoined = (rec) => rec.peerName !== undefined && rec.peerName !== null;
/**
 * Whether the sender `from` of a direct chat, not the user, is somebody else
 * than the contact: the first to write there is taken for the contact.
 */
const isThird = (rec, from) => !!rec.peers?.length && from !== rec.peers[0];
/** The unread reactions of a chat; a version that does not know them counts and resets `unread` alone. */
const unreadReactions = ({ reacted = [], unread = 0 }) => (reacted.reduce((n, x) => n + x.n, 0) <= unread ? reacted : []);
/** Whether another group continues this one, which is then read only. */
/** How long the answer to `push` is waited for. */
export const PUSH_ANSWER_MS = 30000;

export const isContinued = (rec) => !!rec.continuedBy?.length;

export class ChatError extends Error {
  constructor(code, message) { super(message || code); this.name = 'ChatError'; this.code = code; }
}

export class Chats {
  /**
   * ctx: {boxes, db, account, emit(event, data), clock, files}
   */
  constructor(ctx) {
    this.ctx = ctx;
    this.rt = new Map();          // chatId -> runtime
    this.order = 0;               // outbox order counter
    this.contactsSig = '';
    this.loaded = false;
    this.retry = new RetryTimer(ctx.clock, () => this.resume());
    this.deletions = new Map(); // chat id -> the deletion running now
    this.reconciling = Promise.resolve();
    this.pushesOff = Promise.resolve(); // the last run of _pushesOff
    this.offQueues = new Map(); // server id -> the last push off sent there
    this._joining = new Map();    // chatId -> joins of it running
    this._reserved = new Map();   // chat id -> the entry a join will add, counted by _blobTakes
  }

  get db() { return this.ctx.db; }
  get account() { return this.ctx.account; }
  emit(e, d) { this.ctx.emit(e, d); }
  now() { return this.ctx.clock.now(); }

  // ---- start-up and the blob -----------------------------------------

  async init() {
    const outbox = await this.db.outboxAll();
    this.order = outbox.reduce((m, i) => Math.max(m, i.order), 0) + 1;
    for (const rec of await this.db.chatAll()) {
      // records from before version 101 have no caughtUp
      rec.caughtUp ??= (rec.cursor || 0) > 0;
      const rt = this._runtime(rec);
      rt.behind = (rec.answersTo ?? 0) < (rec.cursor || 0);
      // a version that does not know reactions read the chat since
      if (rt.behind || !unreadReactions(rec).length) rec.reacted = [];
    }
    for (const rt of this.rt.values()) {
      // a failure must not keep the app from starting: tried again next time
      if (rt.behind) await this._readAnswers(rt).catch((e) => this._err(e));
    }
    this.loaded = true; // from here on a chat not in `rt` does not exist
    await this.reconcile();
    await this.resume().catch((e) => this._err(e));
  }

  /**
   * Adds again the keys the user added that were not in the account yet
   * when the app stopped (`joinArgs`, see _joinChat): a key scanned with
   * no connection is not lost when the app is closed.
   */
  _resumeJoins() {
    for (const rt of this.rt.values()) {
      const a = rt.rec.joinArgs;
      if (a && !rt.rec.inBlob && !this._joining.has(rt.rec.id)) {
        // the user was told `queued` (maybe before a restart): a key given
        // up for good is told now
        this.join({ ...a, secret: rt.secret, keep: true }).catch((e) => {
          if (['lost', 'closed'].includes(e?.code)) this._err(e);
          else this.emit('warning', { code: 'not-done', cause: e?.code || 'error', message: e?.message || String(e) });
        });
      }
    }
  }

  _runtime(rec) {
    let rt = this.rt.get(rec.id);
    if (rt) { rt.rec = rec; return rt; }
    const secret = unb64u(rec.secret, 32);
    rt = {
      rec,
      secret,
      keys: boxKeys(secret),
      filesKeys: boxKeys(filesSecret(secret)),
      box: null,
      state: rec.group ? new GroupState(rec.group) : (rec.kind === 'group' ? new GroupState() : null),
      authKeys: new Map(),
      behind: false, // _readAnswers has not run or failed: it goes on from the same place next time
      reread: false, // _readAnswers has run: every answer stored since is right
      originals: new Originals(this.db, rec.id),
      reacting: Promise.resolve(), // the user's reactions, one after the other (react)
      // pictures drawn once (avatar(), memberAvatar()): SVG strings
      avatar: null,
      memberAvatars: new Map(),
      pumping: false,
      saying: null, // a check of the name in the group that runs now (_repairMembership)
      chain: Promise.resolve(),
      /** The owner token of a group this user owns (derived once), else undefined. */
      get owner() {
        const o = this.rec.owner;
        return o ? (this.ownerText ??= b64u(ownerToken(unb64u(o, 32)))) : undefined;
      },
    };
    this.rt.set(rec.id, rt);
    return rt;
  }

  /** Stores the chat's record. */
  async save(rt) {
    if (rt.state) rt.rec.group = rt.state.toJSON();
    await this.db.chatPut(rt.rec);
  }

  /** Brings the chat records in line with the current blob. */
  reconcile() {
    this.reconciling = this.reconciling.then(() => this._reconcile()).catch((e) => this._err(e));
    return this.reconciling;
  }

  async _reconcile() {
    const acc = this.account;
    // before init() has read the chats of this device each would be taken for
    // a new one, and its record written over; init() comes here itself
    if (!acc || !acc.current || !this.loaded) return;
    for (const e of acc.entries()) {
      const id = boxKeys(e.secret).idText;
      let rt = this.rt.get(id);
      if (!rt) {
        rt = this._runtime(newRecord({ id, kind: e.kind, secret: e.secretText, server: e.server, state: 'active', created: e.created }));
      }
      const rec = rt.rec;
      const wasLeft = rec.left === true;
      // The user joined on two devices at once: the entry that stayed names
      // another sender as the user than this device took for it.
      if (rec.me !== e.me && [rec.me, e.me].some((me) => rt.state?.seen.has(me) || rec.peers?.includes(me))) {
        rec.recheck = true;
        rec.reacted = [];
        rec.unread = 0; // what the user wrote there counts among the unread; the user is on that device now
      }
      Object.assign(rec, {
        kind: e.kind, server: e.server, me: e.me, title: e.title, via: e.via, created: e.created,
        gen: e.gen, left: e.left, replaces: e.replaces, owner: e.owner, self: e.self, inBlob: true,
      });
      if (rec.state === 'joining' || rec.state === 'creating') rec.state = 'active';
      delete rec.joinArgs; // listed: added
      await this.save(rt);
      // Nothing below waits for a chat's server: a chat on a server that
      // does not answer, or wants the client to wait, must not hold up the
      // other chats, the new ones or a key change, which all come through
      // here. Work on a chat runs on its own queue.
      if (rec.state !== 'deleted') {
        if (!e.left) this._follow(rt);
        else if (!wasLeft || rt.box) this._stopFollowingSoon(rt);
      }
      // after _follow: on the box's queue, not beside it on the chat's
      if (rec.recheck) this._exclusive(rt, () => (rt.state ? this._recheckGroup(rt) : this._recheckDirect(rt)));
      if (rec.state === 'deleted') continue;
      if (rec.invitation?.continuing && !rec.pending && !e.left) this._continueSoon(rt);
    }
    // A recreation that the app stopped right after it stored the new group:
    // the old one is closed (markContinued does nothing a second time).
    for (const rt of this.rt.values()) {
      const inv = rt.rec.invitation;
      if (rt.rec.pending && inv?.continuing && inv.replaces) await this.markContinued(inv.replaces, rt.rec.id);
    }
    // not awaited: the app starts, and other chats go on, without the server
    this.pushesOff = this._pushesOff();
    await this._contactsMaybeChanged();
    if (acc.renamed) {
      acc.renamed = false;
      for (const rt of [...this.rt.values()]) await this._sayName(rt).catch((err) => this._err(err));
    }
    this.emit('chats-changed', {});
  }

  /**
   * Marks a group as continued by another one (draft "Recreating a
   * Group"): it is read only from then on.
   */
  async markContinued(oldId, newId) {
    const old = this.rt.get(oldId);
    if (!old || old.rec.kind !== 'group' || oldId === newId || old.rec.continuedBy?.includes(newId)) return;
    old.rec.continuedBy = [...(old.rec.continuedBy || []), newId];
    await this.save(old);
    this.emit('chats-changed', { chatId: oldId });
    this.pump(oldId); // what still waits is not sent there
    this.ctx.files?.resume().catch((e) => this._err(e));
  }

  /**
   * Turns off the notifications of chats marked left, also by another
   * device of the user. Best effort: what fails is tried again with the
   * next change of the account. One at a time on each server: the first
   * request of a connection may name a box deleted meanwhile, and the
   * others must not fail with it. Resolves when this run's are done.
   */
  _pushesOff() {
    const byServer = new Map();
    for (const { rec } of [...this.rt.values()]) {
      if (rec.left && rec.push && rec.state !== 'deleted') {
        const sid = serverId(rec.server);
        byServer.set(sid, [...(byServer.get(sid) || []), rec.id]);
      }
    }
    // each server on its own queue: one that does not answer holds up only
    // itself, also for the runs after this one
    return Promise.all([...byServer].map(([sid, ids]) => {
      const run = (this.offQueues.get(sid) ?? Promise.resolve()).then(async () => {
        for (const id of ids) {
          const rec = this.rt.get(id)?.rec;
          if (!rec?.left || !rec.push || rec.state === 'deleted') continue; // done meanwhile
          await this.setPush(id, rec.push, false).catch((e) => this._err(e));
        }
      });
      this.offQueues.set(sid, run);
      return run;
    }));
  }


  /**
   * The account in use was replaced by one that continues it (a change of
   * the master secret): chats its blob does not list leave the chat list
   * and are no longer followed; their history stays on the device.
   */
  async accountSwitched() {
    const listed = new Set((this.account?.entries() || []).map((e) => boxKeys(e.secret).idText));
    for (const rt of this.rt.values()) {
      if (!rt.rec.inBlob || rt.rec.pending || listed.has(rt.rec.id)) continue;
      rt.rec.inBlob = false;
      if (rt.box) this.ctx.boxes.unfollow(rt.box);
      rt.box = null;
      await this.save(rt);
    }
    await this.reconcile();
  }

  _follow(rt) {
    if (rt.box && rt.box.state === 'active') return;
    if (rt.rec.state === 'deleted') return;
    // the account lists the chat, so its server accepted the user before: a
    // connection that fails is tried again, and other boxes after a refusal
    if (rt.rec.inBlob) this.ctx.boxes.markKnown(rt.rec.server);
    rt.box = this.ctx.boxes.follow({
      keys: rt.keys, server: rt.rec.server, kind: 'messages',
      cursor: rt.rec.cursor || 0, gen: rt.rec.gen ?? null, complete: rt.rec.complete ?? true,
      priority: rt.rec.lastTs || rt.rec.created || 0, live: true,
      handler: {
        onRecord: (box, r) => this._onRecord(rt, r),
        onCursor: (box) => this._onCursor(rt, box),
        onGone: (box, reason) => { rt.going = this._onGone(rt, reason); return rt.going; },
        onSynced: () => {
          const first = !rt.rec.caughtUp;
          rt.rec.caughtUp = true; // at once: the next record may come before the queue runs
          this._enqueue(rt, () => this._onSynced(rt, first));
        },
      },
    });
  }

  /**
   * Stops following a chat marked left, without waiting for its server: a
   * direct chat at once, a group once it is read (_stopFollowing).
   */
  _stopFollowingSoon(rt) {
    if (rt.rec.kind !== 'group') {
      // a hidden chat needs no last read: nothing is checked in it
      if (rt.box && !this._joining.get(rt.rec.id)) this.ctx.boxes.unfollow(rt.box);
      if (!this._joining.get(rt.rec.id)) rt.box = null;
      return;
    }
    rt.stopping ??= this._stopFollowing(rt).catch((e) => this._err(e)).finally(() => { rt.stopping = null; });
  }

  async _stopFollowing(rt) {
    if (!rt.box) return;
    // read up to the head first, so that the membership check is made; a
    // group that cannot be read now is followed until it was (_onSynced):
    // with an old member list a second `leave` could undo a rejoin
    // not awaited by _reconcile: a server that holds it holds only this
    const r = rt.box.state === 'active' ? await this.ctx.boxes.sync(rt.box) : 'ok';
    if (!this.isLeft(rt)) return; // joined again meanwhile
    // only once it was read: an error (a rate limit it gave up on) is no read
    if (rt.rec.kind === 'group' && r !== 'ok' && r !== 'gone') return;
    await this._repairMembership(rt);
    // a join of this chat that started meanwhile reads through this box;
    // it reconciles again when it ends. Joined again on another device
    // meanwhile: the reconcile that saw it follows this box.
    if (this._joining.get(rt.rec.id) || !this.isLeft(rt)) return;
    if (rt.box) this.ctx.boxes.unfollow(rt.box);
    rt.box = null;
  }

  async _onCursor(rt, box) {
    rt.rec.cursor = box.cursor;
    if (!rt.behind) rt.rec.answersTo = box.cursor;
    rt.rec.complete = box.complete;
    if (rt.rec.gen == null && box.gen != null) rt.rec.gen = box.gen;
    await this.save(rt);
  }

  // ---- contacts ------------------------------------------------------

  /**
   * Direct chats in the blob that are not replaced, deleted ones included:
   * [{id, secret, title, left}]. The user's contacts are those not marked
   * left (`contacts()`).
   */
  directChats() { return this._direct().list; }

  /**
   * directChats() and the ids of the contacts among them, worked out once
   * per blob: entries() gives the same array until the blob changes. Two
   * secrets are derived per chat, and the chat list asks with every message.
   */
  _direct() {
    const entries = this.account?.entries() || [];
    if (this.directOf?.entries === entries) return this.directOf;
    const replaced = new Set(entries.filter((e) => e.kind === 'direct' && e.replaces).map((e) => e.replaces));
    const list = entries.filter((e) => e.kind === 'direct' && !replaced.has(b64u(replacesValue(e.secret))))
      .map((e) => ({ id: boxKeys(e.secret).idText, secret: e.secret, title: e.title, left: e.left }));
    this.directOf = { entries, list, contacts: new Set(list.filter((c) => !c.left).map((c) => c.id)) };
    return this.directOf;
  }

  contacts() { return this.directChats().filter((c) => !c.left); }

  /** The user's own title of a chat, or null. */
  title(chatId) { return this.rt.get(chatId)?.rec.title ?? null; }

  /** [{chatId, title}] of chat ids. */
  refs(ids) { return ids.map((id) => ({ chatId: id, title: this.title(id) })); }

  async _contactsMaybeChanged() {
    const sig = this.contacts().map((c) => c.id).sort().join(',');
    if (!this.contactsSig) this.contactsSig = (await this.db.kvGet('contactsSig')) || '-';
    if (sig === this.contactsSig) return;
    this.contactsSig = sig;
    await this.db.kvSet('contactsSig', sig);
    // When the contacts change, the history of every group is checked
    // again, each on its own queue: not awaited, see _reconcile
    for (const rt of this.rt.values()) {
      if (rt.rec.kind === 'group') this._exclusive(rt, () => this._recheckGroup(rt));
    }
  }

  /** Runs fn when no record of the chat is being processed. */
  _exclusive(rt, fn) {
    if (rt.box && rt.box.state === 'active') return this.ctx.boxes.exclusive(rt.box, fn);
    return this._enqueue(rt, fn);
  }

  _enqueue(rt, fn) {
    const p = rt.chain.then(fn).catch((e) => this._err(e));
    rt.chain = p;
    return p;
  }

  _authKey(rt, secretBytes, cacheId) {
    let k = cacheId ? rt.authKeys.get(cacheId) : undefined;
    if (!k) {
      k = authKey(secretBytes, rt.keys.id);
      if (cacheId) rt.authKeys.set(cacheId, k);
    }
    return k;
  }

  _checkInput(rt, contacts) {
    return {
      me: rt.rec.me,
      selfKey: rt.rec.self ? this._authKey(rt, unb64u(rt.rec.self, 32), 'self:' + rt.rec.self) : null,
      contacts: contacts.map((c) => ({ id: c.id, key: this._authKey(rt, c.secret, c.id) })),
    };
  }

  async _recheckGroup(rt) {
    const standing = new Standing(rt.rec.me);
    rt.state = await this._checkGroup(rt, this.contacts(), async (m, r) => {
      const own = m.from === rt.rec.me;
      if (m.own !== own || JSON.stringify(m.author) !== JSON.stringify(r)) await this.db.msgPatch(m.chatId, m.seq, { own, author: r });
      standing.add({ ...m, own, author: r });
    });
    await this._stand(rt, standing);
    delete rt.rec.recheck;
    await this.save(rt);
    this.emit('messages-changed', { chatId: rt.rec.id });
  }

  /** Stores the reactions that stand in chat rt as `standing` worked them out. */
  async _stand(rt, standing) {
    for (const [seq, reactions] of standing.changes()) await this.db.msgPatch(rt.rec.id, seq, { reactions });
    rt.originals.reset();
  }

  /**
   * Reads the replies, quotes and reactions once more that a version which
   * did not know them stored as messages of unknown types: those it
   * received since `answersTo`, also after a newer version had run here.
   * They count as read or unread as they did there. When this failed
   * before, those this version stored since are linked again as well: the
   * messages they answer may have been unknown ones then. An older version
   * also called the contact by the name of whoever said hello last.
   */
  async _readAnswers(rt, since = rt.rec.answersTo ?? 0) {
    const { rec } = rt;
    const to = rec.cursor || 0;
    const found = [];
    for (const type of ANSWER_TYPES) await this.db.msgOfType(rec.id, type, (m) => { if (m.seq > since) found.push(m.seq); });
    if (found.length) {
      const group = rec.kind === 'group';
      rt.originals.reset();
      found.sort((a, b) => a - b); // an answer to an answer finds it
      for (const seq of found) {
        const m = await this.db.msgGet(rec.id, seq);
        if (!m) continue;
        const o = parseObject(m.json);
        const valid = validBody(o, group);
        const fields = { known: true, valid, ...(valid && messageFields(o)) };
        Object.assign(m, fields);
        if (valid) {
          await rt.originals.link(m);
          fields.target = m.target;
          if (m.copy) fields.copy = m.copy;
        }
        await this.db.msgPatch(rec.id, seq, fields);
        rt.originals.stored(m);
      }
      if (rec.preview?.type === 'unknown') {
        const last = await this.db.msgGet(rec.id, rec.lastSeq);
        if (last?.known && last.valid) rec.preview = previewOf(last);
      }
      if (group) await this._recheckGroup(rt);
    }
    if (rec.kind !== 'group' && (found.length || rec.peers?.length > 1)) await this._recheckDirect(rt);
    rec.answersTo = to;
    rt.behind = false;
    await this.save(rt);
    rt.reread = true;
  }

  /** _readAnswers once more if it has not run or failed at the start: before the history is copied. */
  async readBehind(rt) {
    if (!rt.behind) return;
    // no record of a deleted chat comes any more
    if (rt.rec.state === 'deleted') { await this._readAnswers(rt); return; }
    let failed = null;
    await this._exclusive(rt, () => this._readAnswers(rt).catch((e) => { failed = e; }));
    if (failed) throw failed;
  }

  /** The same for a direct chat whose `me` changed: whose each message is, and who else wrote here. */
  async _recheckDirect(rt) {
    const { rec } = rt;
    const peers = [];
    const standing = new Standing(rec.me);
    rec.ownHello = false;
    for await (const m of messagesOf(this.db, rec.id)) {
      const own = m.from === rec.me;
      if (!own && !peers.includes(m.from) && peers.length < MAX_PEERS) peers.push(m.from);
      if (m.valid && m.type === 'hello') {
        if (own) rec.ownHello = true;
        else if (m.from === peers[0]) rec.peerName = cutTitle(m.name, MAX_TITLE);
      }
      if (m.own !== own) await this.db.msgPatch(rec.id, m.seq, { own });
      standing.add({ ...m, own });
    }
    await this._stand(rt, standing);
    rec.peers = peers;
    delete rec.recheck;
    await this.save(rt);
    this.emit('messages-changed', { chatId: rec.id });
  }

  /** Checks the stored messages of group rt against `contacts`; returns the GroupState, calling onResult(m, r) for each. */
  async _checkGroup(rt, contacts, onResult) {
    const state = new GroupState();
    const base = this._checkInput(rt, contacts);
    for await (const m of messagesOf(this.db, rt.rec.id)) {
      if (!m.group) continue;
      const r = state.check({ ...base, from: m.from, M: utf8(m.json), auth: parseObject(m.authText) || Object.create(null),
        type: m.type, valid: m.valid, msg: parseObject(m.json), contiguous: m.contiguous });
      await onResult?.(m, r);
    }
    return state;
  }

  /**
   * The members of group rt that a direct chat confirms, counting direct
   * chats replaced since (draft "Replacing a Direct Chat"): the people a
   * recreated group invites, each through the chat in use with them now.
   * Not for showing authorship: a replaced chat's key may have leaked.
   * Resolves with the GroupState of that check.
   */
  confirmedThroughAnyChat(rt) {
    const all = (this.account?.entries() || []).filter((e) => e.kind === 'direct')
      .map((e) => ({ id: boxKeys(e.secret).idText, secret: e.secret }));
    return this._checkGroup(rt, all);
  }

  // ---- receiving -----------------------------------------------------

  /**
   * Processes one record. What it changes is stored in one transaction: a
   * message without its effects (a member, a name, the unread count) would
   * be dropped as a duplicate when the box is read again. If the storing
   * fails, the chat in memory goes back to what it was and the record is
   * processed again later (box.js, NotStored). The storage may report a
   * failure although it stored the record: `rt.unsure`, the number of the
   * record that failed last, is then no duplicate, and is written over.
   */
  async _onRecord(rt, { seq, ts, record, contiguous }) {
    const pt = openPadded(rt.keys, record);
    if (!pt) return;
    const text = fromUtf8(pt);
    if (text === null) return;
    const o = parseObject(text);
    if (!o) return;
    const isGroup = rt.rec.kind === 'group';
    let msgText, auth = null, m;
    if (isGroup) {
      msgText = member(o, 'msg');
      auth = member(o, 'auth');
      if (!isString(msgText) || !isObject(auth)) return;
      m = validMessage(parseObject(msgText));
    } else {
      msgText = text;
      m = validMessage(o);
    }
    if (!m) return;
    // a duplicate by id is discarded
    const there = await stored(this.db.msgById(rt.rec.id, m.id));
    if (there && !(there.seq === seq && rt.unsure === seq)) {
      // the record itself again: the app stopped before it noted in the
      // chat's record that it has it, maybe an older version, or this one
      // while it read what that one stored
      if (there.seq === seq && !rt.reread && ANSWER_TYPES.includes(there.type)) {
        await stored(this._readAnswers(rt, Math.min(seq - 1, rt.rec.answersTo ?? 0)));
      }
      await this._sent(rt, m.id, seq);
      return;
    }
    const queued = await stored(this._queuedHere(rt, m.id));
    const rec = rt.rec;
    const before = Object.fromEntries(RECEIVED.map((k) => [k, rec[k]]));
    const groupBefore = rec.group; // rt.state as it was last stored
    const warnings = [];
    const known = isKnownType(m.type);
    const valid = known && validBody(m, isGroup);
    const msg = {
      chatId: rt.rec.id, seq, serverTs: ts, id: m.id, from: m.from, ts: m.ts, type: m.type, json: msgText,
      own: m.from === rt.rec.me, known, valid, quiet: m.quiet === true, contiguous: contiguous === true,
      group: isGroup,
    };
    if (isGroup) {
      msg.authText = stringify(auth);
      const r = rt.state.check({ ...this._checkInput(rt, this.contacts()), from: m.from, M: utf8(msgText),
        auth, type: m.type, valid, msg: m, contiguous: msg.contiguous });
      msg.author = r;
      if (r.status === 'own-forgery') {
        warnings.push({ code: 'forgery-own-name', message: 'someone wrote in your name in this group' });
      } else if (r.status === 'forgery') {
        warnings.push({ code: 'forgery', contacts: r.named, message: 'a contact wrote in the name of another member' });
      } else if (r.status === 'contested' && !r.contested) {
        warnings.push({ code: 'contested', contacts: r.named, message: 'several contacts wrote as the same member' });
      }
      if (msg.own && valid && m.type === 'hello' && r.status === 'own') rt.rec.ownHello = true;
    } else {
      if (msg.own) {
        if (valid && m.type === 'hello') rt.rec.ownHello = true;
      } else {
        const peers = new Set(rt.rec.peers || []);
        if (!peers.has(m.from) && peers.size < MAX_PEERS) {
          peers.add(m.from);
          rt.rec.peers = [...peers];
          if (peers.size > 1) {
            warnings.push({ code: 'third-participant', message: 'someone else knows the key of this chat' });
          }
        }
        if (valid && m.type === 'hello' && !isThird(rec, m.from)) rec.peerName = cutTitle(m.name, MAX_TITLE);
      }
    }
    if (valid) Object.assign(msg, messageFields(m));
    let patches = []; // the reactions of the message that a reaction is on
    if (msg.original) {
      await stored(rt.originals.link(msg));
      if (m.type === 'reaction') patches = await stored(rt.originals.react(msg, rec.me));
    }
    if (msg.own) rt.rec.lastOwnTs = Math.max(rt.rec.lastOwnTs || 0, ts || 0);
    if (isNews(msg)) {
      rt.rec.lastSeq = seq;
      rt.rec.lastTs = Math.max(rt.rec.lastTs || 0, ts || 0);
      // a reaction that changes nothing (a forgery) is told by its warning only
      if (m.type !== 'reaction' || counts(msg)) rt.rec.preview = previewOf(msg);
      // The history a device gets with its first read of a chat is not
      // news; everything later is, also what came while it was offline.
      // An own message from another device: the user read the chat there.
      // (one that only claims to be the user's is news)
      if (!msg.own || msg.author?.status === 'own-forgery') {
        if (rt.rec.caughtUp) {
          rt.rec.unread = (rt.rec.unread || 0) + 1;
          if (m.type === 'reaction') this._reacted(rec, msg, patches);
        }
      } else if (!queued) {
        rt.rec.unread = 0;
        rt.rec.reacted = [];
      }
    }
    if (rt.state) rec.group = rt.state.toJSON();
    try {
      await stored(this.db.recordPut(rec, msg, patches));
    } catch (e) {
      rt.unsure = seq;
      rt.originals.reset();
      Object.assign(rec, before);
      if (rt.state) {
        rec.group = groupBefore;
        rt.state = new GroupState(groupBefore);
      }
      throw e;
    }
    rt.unsure = null;
    rt.originals.stored(msg);
    if (m.type === 'reaction' && valid) rt.originals.reacted(msg, patches);
    // Not part of the transaction: if it is missed, the record read again as
    // a duplicate does it.
    await this._sent(rt, m.id, seq);
    for (const w of warnings) this.emit('warning', { ...w, chatId: rec.id, seq });
    if (valid && m.type === 'invite' && !isGroup && !msg.own) this.emit('invitation', { chatId: rec.id, seq, title: m.title });
    // `touched`: the message whose reactions it changed
    const touched = patches[0]?.seq ?? (msg.reactions ? seq : null);
    this.emit('message', { chatId: rt.rec.id, message: this.view(rt, msg), ...(m.type === 'reaction' && { touched }) });
    // the one it replaced stood elsewhere (js/answers.js): rare, so the feed is read again
    if (patches.length > 1) this.emit('messages-changed', { chatId: rec.id });
  }

  /**
   * Notes an unread reaction in the chat's record: {seq, emoji, on, from,
   * n}, `seq` the message it is on, so that the chat opens there, `n` how
   * many unread ones of this person with this emoji it stands for. Nothing
   * for one that changes nothing, or is taken back from a message that is
   * not in the chat.
   */
  _reacted(rec, m, patches) {
    const seq = patches[0]?.seq ?? (m.reactions ? m.seq : null);
    if (seq === null || !counts(m)) return;
    const same = (x) => x.seq === seq && x.emoji === m.emoji && x.from === m.from;
    const list = rec.reacted || [];
    const n = (list.find(same)?.n || 0) + 1;
    rec.reacted = [...list.filter((x) => !same(x)), { seq, emoji: m.emoji, on: m.on, from: m.from, n }].slice(-MAX_REACTED);
  }

  /** Whether message `id` of the chat waits in this device's send queue. */
  async _queuedHere(rt, id) { return (await this.db.outboxGet(id))?.chatId === rt.rec.id; }

  /** Drops a stored message from the send queue. */
  async _sent(rt, id, seq) {
    if (!await this._queuedHere(rt, id)) return;
    await this.db.outboxDel(id);
    this.emit('sent', { chatId: rt.rec.id, id, seq });
  }

  async _onSynced(rt, first) {
    if (first) await this.save(rt);
    await this._repairMembership(rt);
    if (rt.rec.left && rt.box) this.reconcile(); // left while the group could not be read
    this.emit('chats-changed', { chatId: rt.rec.id });
  }

  /**
   * Direct chats: write a missing own `hello`. Groups: write the `hello`
   * or `leave` the blob calls for, after reading the account box again
   * (draft "Members, Name and Leaving").
   */
  async _repairMembership(rt) {
    const rec = rt.rec;
    if (!rec.inBlob || rec.state !== 'active' || rec.pending) return;
    if (rec.kind === 'group' && this.isLeft(rt)) await this._dropHellos(rt);
    if (await this._queued(rt, ['hello', 'leave'])) return;
    if (rec.kind === 'direct') {
      if (!rec.left && !rec.ownHello) await this.enqueue(rt, 'hello', { name: this.account.name });
      return;
    }
    if (rec.kind !== 'group') return;
    const member = rt.state.isMember(rec.me);
    if (rec.left === member) {
      // the blob and the group disagree: read the account box again
      await this.ctx.boxes.sync(this.account.box);
      const e = this.account.entryBySecret(rec.secret);
      if (!e || e.left !== rec.left) return;
      if (await this._queued(rt, ['hello', 'leave'])) return;
      if (!rec.left && !rt.state.isMember(rec.me)) await this.enqueue(rt, 'hello', { name: this.account.name });
      else if (rec.left && rt.state.isMember(rec.me)) await this.enqueue(rt, 'leave', {});
      return;
    }
    // not awaited: the account's server may be down, and the group goes on
    if (member && !rt.saying) {
      rt.saying = this._sayName(rt, { reread: true }).catch((e) => this._err(e)).finally(() => { rt.saying = null; });
    }
  }

  /** Whether the blob marks the chat left; its record follows the blob a moment later. */
  isLeft(rt) { return !!(this.account?.entryBySecret(rt.rec.secret) || rt.rec).left; }

  /**
   * Drops the `hello`s that wait for a group the user has left meanwhile,
   * maybe on another device: one sent after the `leave` would make the
   * user a member again, and the group is not followed any more. The
   * server may hold one already whose answer is not here yet, so a
   * `leave` takes its place.
   */
  async _dropHellos(rt) {
    const waiting = (await this.db.outboxAll()).filter((i) => i.chatId === rt.rec.id);
    const hellos = waiting.filter((i) => i.preview?.type === 'hello');
    if (!hellos.length) return;
    // first: closed in between, both are sent in their order
    if (hellos.some((i) => i.state !== 'failed') && !waiting.some((i) => i.preview?.type === 'leave')) await this.enqueue(rt, 'leave', {});
    for (const i of hellos) await this.db.outboxDel(i.id);
  }

  /** The reverse: a `leave` still waiting when the user has joined the group again would undo that. */
  async _dropLeaves(rt) {
    for (const i of await this.db.outboxAll()) {
      if (i.chatId === rt.rec.id && i.preview?.type === 'leave') await this.db.outboxDel(i.id);
    }
  }

  /** Whether the group does not know the user's present name, nor will from the send queue. */
  async _nameBehind(rt) {
    const { rec } = rt;
    if (rec.kind !== 'group' || !rec.inBlob || this.isLeft(rt) || rec.state !== 'active' || rec.pending || isContinued(rec)) return false;
    // a refused `hello` counts too: the same one would be refused again
    const last = (await this.db.outboxAll()).filter((i) => i.chatId === rec.id && ['hello', 'leave'].includes(i.preview?.type)).at(-1);
    if (last) return last.preview.type === 'hello' && last.preview.name !== this.account.name;
    return rt.state.isMember(rec.me) && rt.state.members.get(rec.me).name !== cutTitle(this.account.name, MAX_TITLE);
  }

  /**
   * Tells a group the user's new name with a `hello` (draft "Members, Name
   * and Leaving"). Only groups: in a direct chat the other person sees the
   * name they gave the chat, and the record would only notify them of
   * nothing. The device that stored the new name does it at once; `reread`
   * is for what was interrupted or written by another device, found when a
   * group was read: the account box is read again first, so that a device
   * with an outdated blob does not bring the old name back.
   */
  async _sayName(rt, { reread = false } = {}) {
    if (!await this._nameBehind(rt)) return;
    if (reread && (await this.ctx.boxes.sync(this.account.box) !== 'ok' || !await this._nameBehind(rt))) return;
    await this.enqueue(rt, 'hello', { name: this.account.name });
  }

  async _queued(rt, types) {
    return (await this.db.outboxAll()).some((i) => i.chatId === rt.rec.id && types.includes(i.preview?.type) && i.state !== 'failed');
  }

  /**
   * The box of a chat was deleted (draft "Deleting a Chat", "Deleting a
   * Group") or created again: the chat stays as history.
   */
  async _onGone(rt, reason) {
    const rec = rt.rec;
    if (rec.state === 'deleted') return;
    const own = rec.deleting; // this device's own deletion, whose answer was lost
    // a key being added whose chat is gone: the join says so itself, and
    // there was no chat of the user's to keep as history
    const adding = rec.state === 'joining' && !rec.inBlob;
    rec.state = 'deleted';
    delete rec.deleting;
    rt.box = null;
    if (!own) {
      // in one write with the state and before the queue is dropped: what the
      // user wrote is kept nowhere else
      const items = await this._unsent(rec.id);
      if (items.length) rec.unsent = { items };
    }
    await this.save(rt);
    // the files box goes too, in case a deletion was interrupted; best
    // effort: it is usually gone already, and del reports a refusal in its
    // result, which does not matter here
    if (rec.kind === 'direct' || rt.owner) this.ctx.boxes.del(rt.filesKeys, rec.server, { owner: rt.owner }).catch((e) => this._err(e));
    await this._dropQueue(rec.id);
    await this._dropUploads(rec.id);
    if (!adding) this.emit('warning', { code: 'chat-deleted', chatId: rec.id, message: 'this chat was deleted on the server' });
    this.emit('chats-changed', { chatId: rec.id });
    // its history becomes an archive and the chat leaves the chat list (plan 3.8)
    this.ctx.archives?.keepDeleted(rec.id).catch((e) => this._err(e));
  }

  /** What the user wrote to a chat and still waits: the texts and the names of files, in order. */
  async _unsent(chatId) {
    const out = [];
    for (const i of (await this.db.outboxAll()).filter((x) => x.chatId === chatId)) {
      const { type, text, file } = i.preview || {};
      if (!['text', 'reply', 'quote', 'file'].includes(type)) continue;
      if (await this.db.msgById(chatId, i.id)) continue; // stored after all; only the answer was lost
      out.push(type === 'file' ? { name: file?.name ?? '' } : { text });
    }
    for (const t of await this.db.transferAll()) if (t.dir === 'up' && t.chatId === chatId) out.push({ name: t.name });
    return out;
  }

  /**
   * What was not sent because its chat was deleted by somebody else:
   * [{chatId, title, items: [{text} | {name}]}], until seenUnsent().
   */
  unsent() {
    return [...this.rt.values()].filter((rt) => rt.rec.unsent)
      .map((rt) => ({ chatId: rt.rec.id, title: this.chatView(rt).title, items: rt.rec.unsent.items }));
  }

  /** The user has seen what unsent() told about a chat. */
  async seenUnsent(chatId) {
    const rt = this.get(chatId);
    delete rt.rec.unsent;
    await this.save(rt);
  }

  // ---- views for the UI ------------------------------------------------

  /**
   * The chat's picture, an SVG string (js/avatar.js): a person for a
   * direct chat, three people for a group. It comes from the chat's
   * secret, so both sides see the same one.
   */
  avatar(chatId) {
    const rt = this.get(chatId);
    rt.avatar ??= chatPicture(rt.secret, rt.rec.kind);
    return rt.avatar;
  }

  /** A group member's small picture: the same for every member of the group, another in another group. */
  memberAvatar(chatId, from) {
    const rt = this.get(chatId);
    if (rt.rec.kind !== 'group') throw new ChatError('notgroup');
    if (typeof from !== 'string' || !from) throw new ChatError('nomember');
    let a = rt.memberAvatars.get(from);
    if (!a) rt.memberAvatars.set(from, a = memberPicture(rt.secret, from));
    return a;
  }

  /** The UI form of a chat record. */
  chatView(rt) {
    const r = rt.rec;
    return {
      id: r.id, kind: r.kind, title: rt.state?.title || r.title,
      server: r.server, via: r.via || null, created: r.created,
      left: !!r.left, deleted: r.state === 'deleted', state: r.state, pending: !!r.pending,
      archived: r.state === 'deleted' && r.archived !== undefined, archive: r.archived || null,
      peerName: r.peerName ?? null, owner: !!r.owner, unread: r.unread || 0, reacted: unreadReactions(r),
      lastTs: shownTime(r.lastTs || 0), preview: r.preview || null, closed: isContinued(r),
      continuedBy: r.continuedBy || [], thirdParticipant: (r.peers || []).length > 1,
      canShowKey: !r.pending && (r.kind === 'group' ? !r.left : !hasJoined(r)),
      replaced: r.kind === 'direct' && !r.left && (!this._direct().contacts.has(r.id) || this._replacing(rt)),
    };
  }

  /**
   * Whether a direct chat on this device, not made yet, replaces rt: until
   * it is in the blob, rt counts as replaced, so no second replacement is
   * offered (one made offline answers `queued`).
   */
  _replacing(rt) {
    let mark;
    for (const x of this.rt.values()) {
      if (!x.rec.pending || !x.rec.replaces) continue;
      mark ??= b64u(replacesValue(rt.secret));
      if (x.rec.replaces === mark) return true;
    }
    return false;
  }

  /** The UI form of a stored message. */
  view(rt, m) {
    const out = {
      chatId: m.chatId, seq: m.seq, id: m.id, from: m.from, ts: shownTime(m.ts), serverTs: shownTime(m.serverTs), type: m.type,
      own: m.own, pending: false, shown: isShown(m),
    };
    // a quiet record of an unknown type is skipped (draft, "Reader Rules")
    if (!m.known && out.shown) out.placeholder = 'newer-version';
    if (m.text !== undefined) out.text = m.text;
    if (m.name !== undefined) out.name = m.name;
    if (m.title !== undefined) out.title = m.title;
    if (m.file) out.file = { ...m.file, download: m.download || null };
    if (m.original) out.original = this._originalView(rt, m.original, m.target);
    if (m.fragment !== undefined) out.fragment = m.fragment;
    if (m.type === 'reaction') { out.text = m.emoji; out.on = m.on; }
    if (m.reactions?.length) out.reactions = m.reactions.map((e) => this._reactionView(rt, e));
    if (m.invite) out.invite = { title: m.invite.title, server: m.invite.server, replaces: !!m.invite.replaces };
    if (rt.rec.kind === 'direct' || m.author) out.author = this._authorView(rt, m);
    if (rt.rec.kind === 'direct') {
      if (!m.own && isThird(rt.rec, m.from)) out.warning = 'third-participant';
    } else if (m.author) {
      const a = m.author;
      if (a.status === 'own-forgery') out.warning = 'forgery-own-name';
      else if (a.status === 'forgery') { out.warning = 'forgery'; out.warningContacts = this.refs(a.named); }
      else if (a.status === 'contested' || a.contested) { out.warning = 'contested'; out.warningContacts = this.refs(a.named); }
    }
    return out;
  }

  /** Who wrote a message or put a reaction. */
  _authorView(rt, { from, own, author }) {
    if (rt.rec.kind === 'direct') return own ? { status: 'own' } : { status: 'peer', name: isThird(rt.rec, from) ? null : rt.rec.peerName ?? null };
    return { status: author.status, contacts: this.refs(author.writers || []), name: this._nameOf(rt, from),
      confirmed: author.status === 'own' || (author.status === 'contact' && !author.contested) };
  }

  /** The name of the sender `from` of a chat: a member's own one, or the user's for the contact; null if none is known. */
  _nameOf(rt, from) {
    if (rt.rec.kind === 'group') return rt.state?.members.get(from)?.name ?? null;
    return from === rt.rec.peers?.[0] ? rt.rec.title || rt.rec.peerName || null : null;
  }

  /**
   * The UI form of the message an answer refers to, as its copy has it:
   * {seq (null: not in this chat), from, own, name, contacts (of a group:
   * those the user knows this member as), ts, text | file: {name, size}}.
   * The names say only whom the answer means: nothing confirms it.
   */
  _originalView(rt, o, seq) {
    const own = o.from === rt.rec.me;
    const out = { seq: seq ?? null, from: o.from, own, name: own ? null : this._nameOf(rt, o.from), ts: shownTime(o.ts) };
    if (rt.state && !own && !rt.state.bindings.get(o.from)?.contested) out.contacts = this.refs([...rt.state.boundTo(o.from)]);
    if (o.name === undefined) out.text = o.text;
    else out.file = { name: o.name, size: o.size };
    return out;
  }

  /** The UI form of a reaction that stands on a message: {emoji, from, own, author, third}. */
  _reactionView(rt, e) {
    const own = e.from === rt.rec.me;
    return { emoji: e.emoji, from: e.from, own, author: this._authorView(rt, { ...e, own }),
      third: rt.rec.kind === 'direct' && !own && isThird(rt.rec, e.from) };
  }

  pendingView(item) {
    const p = item.preview;
    const out = { chatId: item.chatId, seq: null, id: item.id, from: null, ts: item.created, type: p.type,
      own: true, pending: true, failed: item.state === 'failed', waiting: item.state === 'waiting',
      shown: SHOWN_TYPES.has(p.type), text: p.text,
      file: p.file, author: { status: 'own' } };
    // `id`: a message that waits in the queue as well has no `seq` yet
    if (p.original) out.original = { ...this._originalView(this.get(item.chatId), p.original, p.target), id: p.to };
    if (p.fragment !== undefined) out.fragment = p.fragment;
    if (p.type === 'reaction') out.on = p.on;
    return out;
  }

  /** The user's reactions still in the send queue `items`, on the messages of `views` they are on. */
  _overlay(rt, views, items) {
    const byId = new Map(views.map((v) => [v.id, v]));
    for (const { state, preview: p } of items) {
      const v = p?.type === 'reaction' && state !== 'failed' ? byId.get(p.to) : null;
      if (!v) continue;
      const list = (v.reactions || []).filter((e) => !e.own || e.emoji !== p.text);
      if (p.on) list.push({ emoji: p.text, from: rt.rec.me, own: true, author: { status: 'own', confirmed: true }, third: false });
      if (list.length) v.reactions = list;
      else delete v.reactions;
      if (v.type === 'reaction') v.shown = !!list.length || !!v.warning;
    }
    return views;
  }

  list() {
    return [...this.rt.values()].filter((rt) => rt.rec.inBlob || rt.rec.pending || rt.rec.state === 'deleted')
      .map((rt) => this.chatView(rt)).sort((a, b) => (b.lastTs || b.created || 0) - (a.lastTs || a.created || 0));
  }

  get(chatId) {
    const rt = this.rt.get(chatId);
    if (!rt) throw new ChatError('nochat', 'no such chat');
    return rt;
  }

  /**
   * A page of a chat's messages, oldest first: the last `limit` (and the
   * queued ones after them), the last `limit` before the number `before`,
   * or the first `limit` after the number `after`.
   */
  async messages(chatId, { before, after, limit = 50 } = {}) {
    const rt = this.get(chatId);
    const stored = await this.db.msgList(chatId, { before, after, limit });
    const out = stored.map((m) => this.view(rt, m));
    const queue = (await this.db.outboxAll()).filter((i) => i.chatId === chatId);
    if (before === undefined && after === undefined) for (const i of queue) if (i.preview.type !== 'reaction') out.push(this.pendingView(i));
    return this._overlay(rt, out, queue);
  }

  /** One stored message of a chat as messages() gives it, or null. */
  async message(chatId, seq) {
    const rt = this.get(chatId);
    const m = await this.db.msgGet(chatId, seq);
    if (!m) return null;
    return this._overlay(rt, [this.view(rt, m)], (await this.db.outboxAll()).filter((i) => i.chatId === chatId))[0];
  }

  async markRead(chatId) {
    const rt = this.get(chatId);
    if (rt.rec.unread || rt.rec.reacted?.length) { rt.rec.unread = 0; rt.rec.reacted = []; await this.save(rt); this.emit('chats-changed', { chatId }); }
  }

  /**
   * Member list of a group: {members: [{from, name, own, contacts, contested}],
   * confirmedContacts, lookAlike, title}. lookAlike lists groups of names
   * that look alike, each name as {from} (a member) or {chatId} (a contact).
   */
  members(chatId) {
    const rt = this.get(chatId);
    if (rt.rec.kind !== 'group') throw new ChatError('notgroup');
    const st = rt.state;
    const out = [];
    for (const [from, m] of st.members) {
      if (!m.member) continue;
      const contacts = this.refs([...st.boundTo(from)]);
      const b = st.bindings.get(from);
      out.push({ from, name: m.name, own: from === rt.rec.me, contacts, contested: !!b?.contested });
    }
    const confirmedContacts = this.refs(st.confirmedContacts());
    const names = [
      ...out.map((x) => ({ name: x.name, ref: { from: x.from } })),
      ...confirmedContacts.map((c) => ({ name: c.title, ref: { chatId: c.chatId } })),
    ];
    const alike = lookAlikes(names).map((l) => l.map((x) => x.ref));
    return { members: out, confirmedContacts, lookAlike: alike, title: st.title || rt.rec.title };
  }

  // ---- sending -------------------------------------------------------

  /**
   * Builds, seals and queues a message (draft "Sending"). For groups the record carries the
   * authorship tags; for a message too large with every tag, the tags of
   * contacts that are not confirmed members are left out. `fileId`: the
   * message of this uploaded file takes the place of its transfer. `needs`:
   * the id of a message still in the queue that this one refers to.
   */
  async enqueue(rt, type, body, preview, fileId = null, needs = undefined) {
    const rec = rt.rec;
    const id = b64u(random(16));
    const m = buildMessage(id, this.now(), rec.me, type, body);
    const msgText = stringify(m);
    let plaintext = msgText;
    if (rec.kind === 'group') {
      plaintext = this._groupRecord(rt, type, msgText);
      await this.save(rt);
    }
    const record = sealText(rt.keys, plaintext);
    if (record.length > MAX_RECORD) throw new ChatError('toolarge', 'the message is too long');
    const item = {
      id, chatId: rec.id, order: this.order++, record, created: m.ts, state: 'queued',
      preview: preview || { type, text: body.text, name: body.name },
    };
    if (needs) item.needs = needs;
    if (fileId) await this.db.outboxFile(item, fileId);
    else await this.db.outboxPut(item);
    this.emit('message', { chatId: rec.id, message: this.pendingView(item) });
    this.pump(rec.id);
    return id;
  }

  pumpAll() { for (const id of this.rt.keys()) this.pump(id); }

  /** Sends the queued records of a chat, one at a time, in order. */
  pump(chatId) {
    const rt = this.rt.get(chatId);
    if (!rt || rt.pumping) return;
    rt.pumping = true;
    this._pumpLoop(rt).catch((e) => this._err(e)).finally(() => { rt.pumping = false; });
  }

  /** Puts queued records in order (draft "Sending"); a refused one is marked failed. */
  async _pumpLoop(rt) {
    for (;;) {
      // until the chat is created its box may not exist: notfound would
      // look like a deletion and drop what was written
      if (rt.rec.pending) return;
      if (rt.rec.kind === 'group') {
        if (this.isLeft(rt)) await this._dropHellos(rt);
        else await this._dropLeaves(rt);
      }
      const items = (await this.db.outboxAll()).filter((i) => i.chatId === rt.rec.id && i.state !== 'failed');
      if (items.length === 0) return;
      const item = items[0];
      const stale = () => isContinued(rt.rec) && !['hello', 'leave'].includes(item.preview?.type);
      if (stale()) {
        // the group may have been made anew without someone who still reads it
        await this._refused(rt, item, 'continued');
        continue;
      }
      if (item.needs) {
        // An answer goes only after the message it refers to was stored. That
        // one was before it in the queue: not stored by now, it never will be.
        if (await this.db.msgById(rt.rec.id, item.needs)) delete item.needs;
        else { await this._refused(rt, item, 'original'); continue; }
      }
      const target = rt.box && rt.box.state === 'active' ? rt.box : { keys: rt.keys, server: rt.rec.server };
      const res = await this.ctx.boxes.put(target, item.record, { stale });
      if (res.ok) {
        // The record comes back through the followed box as the user's own
        // message. The queued item goes only after that message is stored
        // (_sent from the receiving side), so that messages() never misses
        // it in between: a feed refreshed in that moment lost the message
        // until the next refresh. Without a followed box nothing comes back.
        if (target === rt.box) await this.ctx.boxes.settle(rt.box);
        for (const i of await this.db.outboxAll()) {
          if (i.needs === item.id) { delete i.needs; await this.db.outboxPut(i); }
        }
        await this._sent(rt, item.id, res.seq);
        continue;
      }
      switch (res.err) {
        case 'limit':
        case 'invite':
          if (stale()) continue;
          item.state = 'waiting';
          await this.db.outboxPut(item);
          this.emit('warning', { code: res.err, chatId: rt.rec.id,
            message: res.err === 'invite' ? 'the invite code of this chat\'s creator is disabled' : 'the server is out of space' });
          this.retry.arm();
          return;
        case 'stale': continue;
        case 'notfound': {
          // after the records of the box that already arrived
          const { box } = rt;
          if (box) await this.ctx.boxes.exclusive(box, () => this.ctx.boxes.gone(box, 'notfound'));
          else await this._onGone(rt, 'notfound');
          await rt.going; // notes what is not sent, so the item goes last
          await this._dropQueued(item);
          continue;
        }
        default:
          if (TRANSIENT.has(res.err)) return; // resumed after reconnecting
          await this._refused(rt, item, res.err);
          continue;
      }
    }
  }

  /**
   * A queued message that will never be stored: marked failed, for the user
   * to see and discard. A reaction leaves the queue at once: the message it
   * is on shows it no more, and the event tells the user (`reaction`).
   */
  async _refused(rt, item, code) {
    const reaction = item.preview?.type === 'reaction';
    if (reaction) await this.db.outboxDel(item.id);
    else await this.db.outboxPut({ ...item, state: 'failed', error: code });
    this.emit('error', { code, chatId: rt.rec.id, id: item.id, message: 'a message could not be stored', ...(reaction && { reaction: true, seq: item.preview.target }) });
  }

  /** After reconnecting (or an hour later): retry what waits. */
  async resume() {
    if (!this.loaded) return; // the server is there before the chats are read: init() ends with this
    for (const i of await this.db.outboxAll()) {
      // not stored: it waits on, and everything else goes on
      if (i.state === 'waiting') await this.db.outboxPut({ ...i, state: 'queued' }).catch((e) => this._err(e));
    }
    for (const rt of this.rt.values()) if (rt.rec.pending) this._resumePending(rt).catch((e) => this._err(e));
    this._resumeJoins();
    // a deletion interrupted on this device, or before a restart, is finished
    for (const rt of this.rt.values()) {
      if (rt.rec.deleting && rt.rec.state !== 'deleted') this.deleteChat(rt.rec.id).catch((e) => this._err(e));
    }
    this.pumpAll();
  }

  /** Waits until nothing is queued for the chat. */
  async flushed(chatId, timeoutMs = 30000) {
    const start = this.now();
    for (;;) {
      const left = (await this.db.outboxAll()).filter((i) => i.chatId === chatId && i.state === 'queued');
      if (left.length === 0) return true;
      if (this.now() - start > timeoutMs) return false;
      await sleep(this.ctx.clock, 10);
    }
  }

  async send(chatId, text) {
    const rt = this.get(chatId);
    this.writable(rt);
    this._checkText(text);
    return this.enqueue(rt, 'text', { text });
  }

  _checkText(text) {
    if (typeof text !== 'string' || text.length === 0) throw new ChatError('empty', 'empty message');
    if (cutChars(text, MAX_TEXT).length < text.length) throw new ChatError('textlong', 'the message is too long');
  }

  /**
   * Answers message `id` of the chat with `text`: a reply, or with
   * `fragment`, a part of the message's text, a quote (draft "Replies,
   * Quotes and Reactions"). Throws `noanswer` for a message that cannot be
   * answered, `fragment` for a part that its text does not hold and
   * `copylong` when no record has room for the copy of it.
   */
  async answer(chatId, id, text, { fragment } = {}) {
    const rt = this.get(chatId);
    this.writable(rt);
    this._checkText(text);
    const to = await this._answered(rt, id);
    if (fragment === undefined) return this._sendAnswer(rt, 'reply', { text, original: to.copy }, to);
    // as it is sent: what I-JSON forbids is replaced there (json.js)
    fragment = cleanText(String(fragment));
    if (to.copy.text === undefined || !holdsFragment(to.copy.text, fragment)) throw new ChatError('fragment', 'the message does not hold this part');
    return this._sendAnswer(rt, 'quote', { text, original: to.copy, fragment }, to);
  }

  /**
   * Puts an emoji on message `id` of the chat, or takes the user's own back
   * (`on` false). Resolves with null when there is nothing to change.
   * Throws `notemoji` for a text that is not exactly one emoji; the user's
   * own reaction from a newer client can still be taken back.
   */
  react(chatId, id, emoji, on = true) {
    const rt = this.get(chatId);
    // one after the other: a second tap looks at what the first one queued
    const p = rt.reacting.then(() => this._react(rt, id, String(emoji), !!on));
    rt.reacting = p.catch(() => {});
    return p;
  }

  async _react(rt, id, emoji, on) {
    this.writable(rt);
    const full = qualify(emoji);
    if (on && !full) throw new ChatError('notemoji', 'not one emoji');
    const to = await this._answered(rt, id);
    const queue = (await this.db.outboxAll()).filter((i) => i.chatId === rt.rec.id);
    const [view] = this._overlay(rt, [{ id: to.id, reactions: (to.message?.reactions || []).map((e) => ({ emoji: e.emoji, own: e.from === rt.rec.me })) }], queue);
    const mine = (view.reactions || []).filter((e) => e.own).map((e) => e.emoji);
    // another client of the user may have put it in a form that is not the full one
    const stands = mine.find((e) => e === emoji) ?? mine.find((e) => full && qualify(e) === full);
    if (on === (stands !== undefined)) return null;
    return this._sendAnswer(rt, 'reaction', { quiet: true, text: stands ?? full, on, original: to.copy }, to);
  }

  /**
   * The message an answer to message `id` refers to: {copy, id, seq,
   * message, needs}. It is the earliest one with the same copy, as every
   * reader finds it; `needs` is its id while it waits in the send queue.
   */
  async _answered(rt, id) {
    const chatId = rt.rec.id;
    // the queue first: a message leaves it only after it was stored
    const item = await this.db.outboxGet(id);
    if (item?.chatId === chatId && !await this.db.msgById(chatId, id)) {
      const p = item.preview;
      // as buildMessage() and stringify() wrote it
      const copy = { from: rt.rec.me, ts: item.created, ...(p.type === 'file' ? { name: cleanText(p.file.name), size: p.file.size } : { text: cleanText(p.text ?? '') }) };
      if (item.state === 'failed' || !ANSWERABLE.has(p.type)) throw new ChatError('noanswer', 'this message takes no answer');
      return { copy, id, seq: null, message: null, needs: id };
    }
    const m = await this.db.msgById(chatId, id);
    // reactions on a message that is not in the chat are held by one of them
    if (m?.type === 'reaction' && m.reactions?.length) return { copy: parseOriginal(parseObject(m.json)), id, seq: m.seq, message: m };
    const copy = m && copyOf(m);
    if (!copy) throw new ChatError('noanswer', 'this message takes no answer');
    const seq = await rt.originals.find(copy, m.seq);
    const first = seq === null ? m : await this.db.msgGet(chatId, seq) ?? m;
    return { copy, id: first.id, seq: first.seq, message: first };
  }

  async _sendAnswer(rt, type, body, to) {
    const preview = { type, text: body.text, on: body.on, fragment: body.fragment, original: shortCopy(to.copy), to: to.id, target: to.seq };
    try {
      return await this.enqueue(rt, type, body, preview, null, to.needs);
    } catch (e) {
      // the user's own text always fits: the copy does not
      if (e?.code === 'toolarge') throw new ChatError('copylong', 'the message is too long to be answered');
      throw e;
    }
  }

  /** Queues the message of a file whose parts are all stored, and drops its transfer. */
  async sendFileMessage(chatId, body) {
    const rt = this.get(chatId);
    return this.enqueue(rt, 'file', pick(body, FILE_ORDER), {
      type: 'file', file: { file: body.file, name: body.name, mime: body.mime, size: body.size, thumb: body.thumb } }, body.file);
  }

  /** Throws unless the user can write to the chat. */
  writable(rt) {
    if (rt.rec.state === 'deleted') throw new ChatError('deleted', 'the chat was deleted');
    if (rt.rec.left) throw new ChatError('left', 'the chat is hidden or left');
    if (!rt.rec.inBlob && !rt.rec.pending) throw new ChatError('nochat', 'the chat is not ready');
  }

  // ---- creating and joining direct chats ------------------------------

  _requireAccount() {
    if (!this.account || !this.account.current) throw new ChatError('noaccount', 'not signed in');
  }

  /**
   * Creates a direct chat (draft "Creating a Direct Chat") and returns
   * {chatId, keyText}. The key is returned only once both boxes exist.
   * `replaces`: the id of a direct chat this one replaces (draft
   * "Replacing a Direct Chat"). `stored(chatId)` runs once the chat is
   * stored on this device, before its boxes are made.
   */
  /**
   * Throws `blobfull` unless the account can list one more chat like
   * `fields`, besides the chats being made or joined, whose entries are
   * not queued yet (a reader of the review 18 fix).
   */
  _blobTakes(fields) {
    // the time and generation as long as they can be
    const big = { created: Number.MAX_SAFE_INTEGER, gen: Number.MAX_SAFE_INTEGER };
    const coming = [...this._reserved.values()];
    for (const rt of this.rt.values()) {
      const r = rt.rec;
      if (r.pending?.op === 'create' && !r.inBlob) {
        coming.push({ secret: r.secret, server: r.server, me: r.me, title: r.title, kind: r.kind, via: r.via,
          owner: r.owner, self: r.self, replaces: r.replaces, ...big });
      }
    }
    if (!this.account.takes({ ...fields, ...big }, coming)) {
      throw new ChatError('blobfull', 'the account cannot list more chats');
    }
  }

  async newContact({ title, via = 'scan', replaces, stored } = {}) {
    this._requireAccount();
    const secret = random(32);
    const me = b64u(random(16));
    let replacesText;
    if (replaces) {
      const old = this.get(replaces);
      if (old.rec.kind !== 'direct') throw new ChatError('notdirect');
      if (this._replacing(old)) throw new ChatError('replacing', 'a chat that replaces this one waits for the server');
      replacesText = b64u(replacesValue(old.secret));
    }
    this._blobTakes({ secret: b64u(secret), server: this.account.server, me, title: cutTitle(title || '', MAX_TITLE),
      kind: 'direct', via: 'text', replaces: replacesText });
    const rt = this._runtime(newRecord({
      id: boxKeys(secret).idText, kind: 'direct', secret: b64u(secret), server: this.account.server, me,
      title: cutTitle(title || '', MAX_TITLE), via: via === 'text' ? 'text' : 'scan', created: this.now(), state: 'creating',
      replaces: replacesText,
    }));
    const hello = buildMessage(b64u(random(16)), this.now(), me, 'hello', { name: this.account.name });
    rt.rec.pending = {
      op: 'create', step: 0,
      records: [sealText(rt.keys, stringify(hello)), seal(rt.filesKeys, new Uint8Array(0))],
    };
    await this.save(rt);
    await stored?.(rt.rec.id);
    await this._resumePending(rt);
    return { chatId: rt.rec.id, keyText: this.keyTextOf(rt, true) };
  }

  /**
   * Creates a group (draft "Creating a Group"); returns {chatId}. With
   * `invitation`, the group continues another one: see recreateGroup;
   * `stored(chatId)` runs once the group is stored on this device.
   */
  async createGroup(title, { invitation, stored } = {}) {
    this._requireAccount();
    title = cutTitle(title, MAX_GROUP_TITLE); // a group made anew has the name a member gave the old one
    const secret = random(32);
    const ownerSecret = random(32);
    const me = b64u(random(16));
    const self = b64u(random(32));
    this._blobTakes({ secret: b64u(secret), server: this.account.server, me, title, kind: 'group',
      owner: b64u(ownerSecret), self });
    const rt = this._runtime(newRecord({
      id: boxKeys(secret).idText, kind: 'group', secret: b64u(secret), server: this.account.server, me, self,
      owner: b64u(ownerSecret), title, created: this.now(), state: 'creating',
    }));
    if (invitation) rt.rec.invitation = { secret: rt.rec.secret, server: rt.rec.server, title, ...invitation };
    // the hello is tagged for every contact; the meta for confirmed members only
    const helloPlain = this._groupPlain(rt, 'hello', { name: this.account.name });
    const metaPlain = this._groupPlain(rt, 'meta', { title });
    rt.rec.pending = {
      op: 'create', step: 0,
      records: [sealText(rt.keys, helloPlain), seal(rt.filesKeys, new Uint8Array(0)), sealText(rt.keys, metaPlain)],
    };
    await this.save(rt);
    await stored?.(rt.rec.id);
    await this._resumePending(rt);
    return { chatId: rt.rec.id };
  }

  /**
   * Finishes what a group that continues another one still has to do once
   * it is in the account (draft "Recreating a Group"): the invitations of
   * a group this device recreated, then closing the old group. Kept in the
   * group's record (rec.invitation.continuing) until it is done.
   */
  async continueGroup(rt) {
    rt.finishing ??= this._continueGroup(rt).finally(() => { rt.finishing = null; });
    return rt.finishing;
  }

  /** A group that was to continue another one is not made: the old one is open again. */
  async _dropContinuation(rt) {
    const old = this.rt.get(rt.rec.invitation?.replaces);
    if (!rt.rec.invitation?.continuing || !old?.rec.continuedBy?.includes(rt.rec.id)) return;
    old.rec.continuedBy = old.rec.continuedBy.filter((x) => x !== rt.rec.id);
    await this.save(old);
    this.emit('chats-changed', { chatId: old.rec.id });
  }

  _continueSoon(rt) {
    if (!rt.finishing) this.continueGroup(rt).catch((e) => this._err(e));
  }

  async _continueGroup(rt) {
    const inv = rt.rec.invitation;
    if (!inv?.continuing || rt.rec.pending || !rt.rec.inBlob || this.isLeft(rt)) return;
    for (const c of [...(inv.invite || [])]) {
      // one contact who cannot be written to now does not stop the others
      await inviteToGroup(this, rt.rec.id, c, { replaces: inv.replaces, exclude: inv.exclude }).catch((e) => this._err(e));
      inv.invite = inv.invite.filter((x) => x !== c);
      await this.save(rt);
    }
    await this.markContinued(inv.replaces, rt.rec.id);
    delete inv.continuing;
    delete inv.invite;
    await this.save(rt);
  }

  _groupPlain(rt, type, body) {
    return this._groupRecord(rt, type, stringify(buildMessage(b64u(random(16)), this.now(), rt.rec.me, type, body)));
  }

  /**
   * The plaintext of a group record (draft "Group Records"): the message
   * with authorship tags for the contacts "Whom to Tag" names and the self
   * tag. A record too large with every tag keeps only the tags of
   * confirmed members. Updates `taggedAll`; the caller saves the chat.
   */
  _groupRecord(rt, type, msgText) {
    const rec = rt.rec;
    const direct = this.directChats();
    const contacts = direct.filter((c) => !c.left).map((c) => c.id);
    const confirmed = new Set(rt.state.confirmedContacts());
    const { ids, all } = whomToTag({
      type, contacts, leftChats: direct.filter((c) => c.left).map((c) => c.id), confirmed,
      taggedAll: new Set(rec.taggedAll || []),
    });
    const secrets = new Map(direct.map((c) => [c.id, c.secret]));
    const build = (list) => {
      const keys = list.map((cid) => this._authKey(rt, secrets.get(cid), cid));
      keys.push(this._authKey(rt, unb64u(rec.self, 32), 'self:' + rec.self));
      return groupRecordText(msgText, makeAuth(utf8(msgText), rec.me, keys));
    };
    let text = build(ids);
    if (recordLength(utf8(text).length) > MAX_RECORD) text = build(ids.filter((c) => confirmed.has(c)));
    if (all) rec.taggedAll = contacts;
    return text;
  }

  /** Continues an interrupted creation: write the records, then the blob entry. */
  async _resumePending(rt) {
    if (rt.resuming) return rt.resuming;
    rt.resuming = this._resumeInner(rt).finally(() => { rt.resuming = null; });
    return rt.resuming;
  }

  async _resumeInner(rt) {
    const rec = rt.rec;
    const p = rec.pending;
    if (!p) return;
    const acc = this.account;
    const invite = acc.invite;
    const owner = rt.owner;
    while (p.step < p.records.length) {
      const files = p.step === 1;
      const target = { keys: files ? rt.filesKeys : rt.keys, server: rec.server };
      // the first two records create the boxes; later ones need no code
      const opts = p.step <= 1 ? { invite, owner } : {};
      const res = await this.ctx.boxes.put(target, p.records[p.step], opts);
      if (rec.pending !== p) return; // cancelled meanwhile
      if (res.err) {
        if (res.err === 'limit' || res.err === 'invite' || TRANSIENT.has(res.err)) {
          this.emit('warning', { code: res.err, chatId: rec.id, message: describePutError(res.err) });
          this.retry.arm();
          throw new ChatError(res.err, describePutError(res.err));
        }
        rec.pending = null;
        rec.state = 'deleted';
        await this.save(rt);
        await this._dropContinuation(rt);
        await this._dropUploads(rec.id);
        throw new ChatError(res.err, describePutError(res.err));
      }
      if (p.step === 0) { rec.gen = res.gen; }
      p.step++;
      await this.save(rt);
    }
    // all records stored: add the entry to the blob
    const r = await acc.addEntry({
      secret: rec.secret, server: rec.server, me: rec.me, title: rec.title, kind: rec.kind,
      via: rec.kind === 'direct' ? rec.via : undefined, created: rec.created, gen: rec.gen,
      owner: rec.owner, self: rec.self, replaces: rec.replaces,
    });
    if (r.err) throw new ChatError(r.err, 'the chat could not be added to the account');
    rec.pending = null;
    rec.inBlob = true;
    rec.state = 'active';
    await this.save(rt);
    await this.reconcile();
    if (rt.box) await this.ctx.boxes.sync(rt.box);
    // what was written and attached before the chat existed
    this.pump(rec.id);
    this.ctx.files?.resume().catch((e) => this._err(e));
  }

  /** Cancels an interrupted creation and deletes the boxes it created. */
  async cancelPending(chatId) {
    const rt = this.get(chatId);
    if (!rt.rec.pending) return;
    // first, so that neither a step under way nor a restart goes on with it
    rt.rec.pending = null;
    rt.rec.deleting = true;
    await this.save(rt);
    await this._dropContinuation(rt);
    await this.ctx.boxes.del(rt.filesKeys, rt.rec.server, { owner: rt.owner });
    await this.ctx.boxes.del(rt.keys, rt.rec.server, { owner: rt.owner });
    await this._dropQueue(chatId);
    this.rt.delete(chatId);
    await this.db.chatDel(chatId);
    await this._dropUploads(chatId);
    this.emit('chats-changed', { chatId });
  }

  /** Drops a queued message that will not be sent, with the copy of its file. */
  async _dropQueued(item) {
    const file = item.preview?.file?.file;
    // the copy first: once the message is dropped nothing names it
    if (file) await this.ctx.files?.dropUnsent(item.chatId, file).catch((e) => this._err(e));
    await this.db.outboxDel(item.id);
  }

  async _dropQueue(chatId) {
    for (const i of await this.db.outboxAll()) if (i.chatId === chatId) await this._dropQueued(i);
  }

  /** Files that were being sent to a chat that is gone; what fails here is done at the next start. */
  async _dropUploads(chatId) { await this.ctx.files?.dropUploads(chatId).catch((e) => this._err(e)); }

  keyTextOf(rt, force) {
    const r = rt.rec;
    if (r.kind === 'direct') {
      if (!force && hasJoined(r)) throw new ChatError('keyhidden', 'the other side has joined; the key is no longer shown');
      return keyText({ kind: 'chat', server: r.server, secret: rt.secret, replaces: r.replaces ? unb64u(r.replaces, 32) : undefined });
    }
    return keyText({ kind: 'group', server: r.server, secret: rt.secret, title: this.chatView(rt).title });
  }

  /** The key of a chat, to show as a QR code or copy as text. */
  chatKeyText(chatId) {
    const rt = this.get(chatId);
    if (rt.rec.pending) throw new ChatError('pending', 'the chat is not created yet');
    if (rt.rec.state === 'deleted') throw new ChatError('deleted', 'the chat was not made or is deleted');
    return this.keyTextOf(rt, false);
  }

  /**
   * Describes a key before it is added: {kind, server, title?, existing
   * (chat id or null), replaces: {chatId, title} | null, refused: reason | null}.
   */
  inspectKey(text) {
    const key = parseKey(text);
    const out = { kind: key.kind, server: key.server, title: key.title ?? null, existing: null, replaces: null, refused: null };
    if (key.kind === 'account') return out;
    const secretText = b64u(key.secret);
    const e = this.account?.entryBySecret(secretText);
    if (e) {
      const want = key.kind === 'chat' ? 'direct' : 'group';
      if (e.kind !== want) out.refused = 'kind';
      else if (!sameServer(e.server, key.server)) out.refused = 'server';
      out.existing = boxKeys(e.secret).idText;
    }
    if (key.replaces) {
      const r = b64u(key.replaces);
      for (const x of this.account?.entries() || []) {
        if (x.kind === 'direct' && b64u(replacesValue(x.secret)) === r) {
          out.replaces = { chatId: boxKeys(x.secret).idText, title: x.title };
        }
      }
    }
    return out;
  }

  /**
   * Adds a chat from its key: joins a direct chat (the receiving side of
   * draft "Creating a Direct Chat") or a group. `acceptReplace` must be
   * true to join a chat whose key says it replaces one of the user's chats
   * (draft "Replacing a Direct Chat").
   */
  async addContact({ keyText: text, title, via = 'text', acceptReplace = false }) {
    this._requireAccount();
    const key = parseKey(text);
    if (key.kind === 'group') return this.join({ kind: 'group', secret: key.secret, server: key.server, title: key.title, keep: true });
    if (key.kind !== 'chat') throw new KeyError('invalid', 'not a chat key');
    const info = this.inspectKey(text);
    if (info.replaces && !acceptReplace) throw new ChatError('confirm-replace', 'the key replaces a chat; ask the user');
    return this.join({
      kind: 'direct', secret: key.secret, server: key.server, title, via,
      replaces: info.replaces ? b64u(key.replaces) : undefined, keep: true,
    });
  }

  /**
   * Joins a chat (draft "Invitations" for groups): reads its messages box,
   * adds the entry (reusing a listed one with its `me` and `self`), then
   * writes a `hello`, tagged for every contact in a group.
   */
  async join(args) {
    const id = boxKeys(args.secret).idText;
    this._joining.set(id, (this._joining.get(id) || 0) + 1);
    try {
      return await this._join(args);
    } finally {
      const n = this._joining.get(id) - 1;
      if (n) this._joining.set(id, n); else { this._joining.delete(id); this._reserved.delete(id); }
    }
  }

  async _join(args) {
    const id = boxKeys(args.secret).idText;
    const back = args.kind === 'direct' && (this.rt.get(id)?.rec || await this.db.chatGet(id))?.state === 'deleted';
    try {
      return await this._joinChat(args, back);
    } catch (e) {
      const rt = this.rt.get(id);
      // only a join whose connection was lost is tried again at the next
      // start; a key the server refused, of a chat that does not exist or
      // on a server that cannot be reached, which the user is told, is not
      if (rt?.rec.joinArgs && !['lost', 'closed'].includes(e?.code) && this._joining.get(id) === 1) {
        delete rt.rec.joinArgs;
        await this.save(rt);
        // given up: an answer that was `queued` must be corrected, even
        // for a failure that is transient elsewhere (`unreachable` comes
        // after the connect timeout, later than the answer)
        if (e && typeof e === 'object') e.final = true;
      }
      // a deleted chat that could not be added again stays deleted
      if (back && rt && rt.rec.state === 'joining' && this._joining.get(id) === 1) {
        rt.rec.state = 'deleted';
        if (rt.box) this.ctx.boxes.unfollow(rt.box);
        rt.box = null;
        await this.save(rt);
        this.emit('chats-changed', { chatId: id });
      }
      throw e;
    }
  }

  async _joinChat({ kind, secret, server, title, via, replaces, invitation, keep }, back) {
    this._requireAccount();
    const secretText = b64u(secret);
    const existing = this.account.entryBySecret(secretText);
    if (existing && (existing.kind !== kind || !sameServer(existing.server, server))) {
      throw new ChatError('refused-key', 'this key does not match the chat listed under its secret');
    }
    if (existing) server = existing.server; // as the account spells it
    if (!existing && server.length > MAX_ADDRESS) throw new ChatError('invalid', 'the address of the server is too long');
    const keys = boxKeys(secret);
    if (!existing) {
      // a title not given becomes the peer's name, at most MAX_TITLE
      const entry = kind === 'group'
        ? { secret: secretText, server, me: b64u(random(16)), title: cutTitle(title, MAX_GROUP_TITLE), kind, self: b64u(random(32)) }
        : { secret: secretText, server, me: b64u(random(16)), title: title ? cutTitle(title, MAX_TITLE) : '\u{1F600}'.repeat(MAX_TITLE), kind, via: 'text', replaces };
      this._blobTakes(entry);
      this._reserved.set(keys.idText, { ...entry, created: Number.MAX_SAFE_INTEGER, gen: Number.MAX_SAFE_INTEGER });
    }
    const rt = this._runtime((await this.db.chatGet(keys.idText))
      || newRecord({ id: keys.idText, kind, secret: secretText, server, state: 'joining', created: this.now() }));
    // so that the user's own earlier messages stay the user's
    if (existing) {
      rt.rec.me = existing.me;
      if (kind === 'group') rt.rec.self = existing.self;
    }
    if (back) rt.rec.state = 'joining';
    // a key the user added is kept until the account lists its chat, so
    // that it is added at the next start if the app is closed meanwhile
    if (keep && !existing) {
      rt.rec.joinArgs = { kind, server, title, via, replaces };
      // only for a restart: a failed write (a full disk) does not stop the join
      await this.save(rt).catch((e) => this._err(e));
    }
    this._follow(rt);
    // the other chats there may be deleted; this box is a new one to try
    if (this.ctx.boxes.status(server) === 'refused') this.ctx.boxes.retry(server);
    const r = await this.ctx.boxes.sync(rt.box);
    if (rt.box?.state !== 'active') {
      throw new ChatError(r === 'refused' ? 'refused' : 'notfound', r === 'refused'
        ? 'the server did not accept the key' : 'the chat does not exist');
    }
    if (r !== 'ok') throw new ChatError(r, 'the chat could not be read');
    // no entry, but this device may know the chat from before (an account
    // made anew without it): the user's messages there stay the user's
    const fields = kind === 'group'
      ? { title: existing ? existing.title : cutTitle(title, MAX_GROUP_TITLE), owner: existing?.owner, self: existing ? existing.self : rt.rec.self ?? b64u(random(32)) }
      : { title: cutTitle(title || rt.rec.peerName || 'Contact', MAX_TITLE), via: via === 'scan' ? 'scan' : 'text', replaces };
    if (invitation) {
      // before the entry: see acceptInvitation
      rt.rec.invitation = invitation;
      await this.save(rt);
    }
    const res = await this.account.addEntry({
      secret: secretText, server, kind, me: existing ? existing.me : rt.rec.me ?? b64u(random(16)),
      created: existing ? existing.created : this.now(), gen: rt.box.gen, ...fields,
    });
    if (res.err) throw new ChatError(res.err, 'the chat could not be added to the account');
    await this.reconcile();
    // the history kept when it was deleted is shown above it again
    if (back && rt.rec.archived !== undefined) {
      if (rt.rec.archived) await this.ctx.archives?.chatBack(rt.rec.id, rt.rec.archived).catch((e) => this._err(e));
      // deleted again later, it is kept again
      delete rt.rec.archived;
      await this.save(rt);
    }
    const joined = kind === 'group' ? rt.state.isMember(rt.rec.me) : rt.rec.ownHello;
    if (!joined && !(await this._queued(rt, ['hello']))) {
      await this.enqueue(rt, 'hello', { name: this.account.name });
    }
    return { chatId: rt.rec.id };
  }

  /** Renames a group: writes a `meta`. */
  async renameGroup(groupId, title) {
    const rt = this.get(groupId);
    if (rt.rec.kind !== 'group') throw new ChatError('notgroup');
    this.writable(rt);
    return this.enqueue(rt, 'meta', { title: String(title) });
  }

  /**
   * Renames a contact: the title of a direct chat's entry in the blob,
   * which only the user's own devices see. A group's name is a `meta`
   * (renameGroup), not this.
   */
  async renameContact(chatId, title) {
    const rt = this.get(chatId);
    if (rt.rec.kind !== 'direct') throw new ChatError('notdirect');
    if (rt.rec.pending || !rt.rec.inBlob) throw new ChatError('pending', 'the chat is not created yet');
    const t = typeof title === 'string' ? title.trim() : '';
    if (!t) throw new ChatError('empty', 'the title is empty');
    if (t.length > MAX_TITLE) throw new ChatError('toolong', 'the title is too long');
    const r = await this.account.patchEntry(rt.rec.secret, { title: t });
    if (r.err) throw new ChatError(r.err);
    await this.reconcile();
  }

  /**
   * Records that the key of a direct chat was given as text (draft,
   * section "Blob": the creator "changes it to `text` once it has given
   * the key as text"). The chat shows it at once; the blob entry follows,
   * now or, while the account cannot be written, when it can: a change
   * the account cannot store now stays queued there.
   */
  async keyGivenAsText(chatId) {
    const rt = this.get(chatId);
    if (rt.rec.kind !== 'direct' || rt.rec.via === 'text') return;
    rt.rec.via = 'text';
    await this.save(rt);
    this.emit('chats-changed', { chatId });
    // A chat still being created writes its entry from the record.
    if (rt.rec.pending || !rt.rec.inBlob) return;
    if ((await this.account.patchEntry(rt.rec.secret, { via: 'text' })).ok) await this.reconcile();
  }

  // ---- hiding, leaving, deleting -------------------------------------

  /** Hides a direct chat: sets `left`; the entry and its `me` stay. */
  async hide(chatId) {
    const rt = this.get(chatId);
    if (rt.rec.kind !== 'direct') throw new ChatError('notdirect');
    const r = await this.account.patchEntry(rt.rec.secret, { left: true });
    if (r.err) throw new ChatError(r.err);
    await this.reconcile();
  }

  /** Leaves a group: sets `left`, then writes `leave`. */
  async leave(chatId) {
    const rt = this.get(chatId);
    if (rt.rec.kind !== 'group') throw new ChatError('notgroup');
    const r = await this.account.patchEntry(rt.rec.secret, { left: true });
    if (r.err) throw new ChatError(r.err);
    // reconcile reads the group up to its head and writes the `leave`; if
    // the server cannot be reached, the `leave` waits for it in the queue
    await this.reconcile();
    const { rec } = rt;
    if (rec.left && rec.state === 'active' && !await this._queued(rt, ['leave'])
      && (rt.state.isMember(rec.me) || await this._queued(rt, ['hello']))) {
      await this.enqueue(rt, 'leave', {});
    }
    await this.flushed(chatId);
  }

  /**
   * Deletes a chat on the server for every participant, groups by their
   * owner only (draft "Deleting a Chat", "Deleting a Group").
   */
  deleteChat(chatId) {
    // one deletion of a chat at a time: resume() may start one while the
    // user's is still running
    let p = this.deletions.get(chatId);
    if (!p) {
      p = (this.get(chatId).rec.pending
        ? this.cancelPending(chatId).then(() => ({ filesRemain: false, archive: null }))
        : this._deleteChat(chatId)).finally(() => this.deletions.delete(chatId));
      this.deletions.set(chatId, p);
    }
    return p;
  }

  async _deleteChat(chatId) {
    const rt = this.get(chatId);
    const rec = rt.rec;
    if (rec.kind === 'group' && !rt.owner) throw new ChatError('notowner', 'only the owner can delete a group');
    const owner = rt.owner;
    // kept until both boxes are gone: an interrupted deletion is finished
    // the next time the server can be reached (draft "Deleting a Chat").
    // Not before the server is there: the user, told that it failed, may
    // go on writing in the chat
    if (!rec.deleting) {
      const { final: f } = await this.ctx.boxes.ask(rt.keys, rec.server, { after: rec.cursor || 0, limit: 1 });
      if (f.t === 'err' && TRANSIENT.has(f.code)) throw new ChatError(f.code, 'the server cannot be reached');
      rec.deleting = true;
      await this.save(rt);
    }
    const f = await this.ctx.boxes.del(rt.filesKeys, rec.server, { owner });
    let filesRemain = false;
    if (f.t === 'err' && f.code === 'denied') filesRemain = true;
    else if (f.t === 'err' && f.code !== 'notfound') throw new ChatError(f.code, 'the files box could not be deleted');
    const m = await this.ctx.boxes.del(rt.keys, rec.server, { owner });
    if (m.t === 'err' && m.code !== 'notfound') throw new ChatError(m.code, 'the chat could not be deleted');
    if (filesRemain) this.emit('warning', { code: 'files-remain', chatId, message: 'the files of this chat remain on the server' });
    // records that arrived before go into the history too
    if (rt.box) await this.ctx.boxes.settle(rt.box);
    if (rt.box) this.ctx.boxes.unfollow(rt.box);
    rt.box = null;
    rec.state = 'deleted';
    delete rec.deleting;
    await this.save(rt);
    await this._dropQueue(chatId);
    await this._dropUploads(chatId);
    this.emit('chats-changed', { chatId });
    // its history becomes an archive and the chat leaves the chat list (plan 3.8)
    const archive = await this.ctx.archives?.keepDeleted(chatId).catch((e) => { this._err(e); return null; });
    return { filesRemain, archive: archive?.id || null };
  }

  /** Deletes a failed message from the queue. */
  async discardQueued(id) {
    const item = await this.db.outboxGet(id);
    if (item) await this._dropQueued(item);
  }

  // ---- push ------------------------------------------------------------

  /**
   * Subscribes this device's push endpoint to the chat's messages box, or
   * removes it (`on` false). Resolves with the final frame.
   */
  async setPush(chatId, endpoint, on = true) {
    const rt = this.get(chatId);
    // once: a `limit` with `retry` comes back to the caller, which keeps it
    const f = await this.ctx.boxes.request(rt.rec.server, 'push', {
      box: rt.keys.idText, token: rt.keys.tokenText, endpoint, off: on ? undefined : true,
    }, { once: this.ctx.boxes.opts.timing?.pushAnswer ?? PUSH_ANSWER_MS }); // shorter in tests
    // a box that no longer exists sends nothing: off is done
    if (f.t === 'ok' || (!on && f.code === 'notfound')) {
      rt.rec.push = on ? endpoint : null;
      await this.save(rt);
    } else if (f.code === 'limit' && f.retry === undefined) {
      this.emit('warning', { code: 'push-limit', chatId, message: 'this chat cannot notify this device' });
    }
    return f;
  }

  // ---- search ----------------------------------------------------------

  /**
   * Messages on this device whose text or file name holds `query`, in
   * every chat or in `chatId` only, newest first: `{total, messages}`,
   * `total` of them in all and at most `limit` views in `messages`. With
   * `after` (the last message of the page before) the page goes on past
   * it, so messages that arrive meanwhile do not shift the pages.
   */
  async search(query, { limit = 200, chatId, after } = {}) {
    const q = String(query).toLocaleLowerCase();
    if (!q) return { total: 0, messages: [] };
    // the texts and file names are read from their indexes, the messages only when they match
    const has = (s) => s.toLocaleLowerCase().includes(q);
    const found = [];
    for (const m of await this.db.msgSearch(chatId, has)) {
      const hay = m.text ?? m.file?.name;
      if (typeof hay === 'string' && has(hay) && this.rt.has(m.chatId)) found.push(m);
    }
    found.sort(newestFirst);
    const from = after ? found.findIndex((m) => newestFirst(after, m) < 0) : 0;
    const page = from < 0 ? [] : found.slice(from, from + limit);
    return { total: found.length, messages: page.map((m) => this.view(this.rt.get(m.chatId), m)) };
  }

  /**
   * Erases from this device what was written in chat rt: every message but
   * the records groups and invitations are read from (joins, leaves, group
   * names, invitations), which hold nothing anyone wrote to the other.
   */
  async eraseMessages(rt) {
    for await (const m of messagesOf(this.db, rt.rec.id)) {
      if (!STRUCTURE.has(m.type)) await this.db.msgDel(rt.rec.id, m.seq);
    }
    rt.originals.reset();
    rt.rec.preview = null;
    rt.rec.unread = 0;
    rt.rec.reacted = [];
    await this.save(rt);
    this.emit('messages-changed', { chatId: rt.rec.id });
  }

  _err(e) {
    if (e instanceof ChatError || e instanceof KeyError) return;
    this.emit('error', { code: 'internal', message: String(e && e.message || e) });
    console.error(e);
  }

  close() {
    this.retry.close();
  }
}



/** The order of search results: by the server's time, newest first, then by chat and number. */
function newestFirst(a, b) {
  return (b.serverTs || 0) - (a.serverTs || 0) || (a.chatId < b.chatId ? 1 : a.chatId > b.chatId ? -1 : 0) || b.seq - a.seq;
}

/** A new chat record: nothing read or received yet. */
function newRecord(fields) {
  return { cursor: 0, complete: true, peers: [], unread: 0, caughtUp: false, ...fields };
}
