// The facade the user interface uses. See README.md in this folder.
//
//   const client = await Client.open({ storage, fileStore });
//   client.on('message', ({chatId, message}) => ...);
//   if (!client.signedIn) await client.createAccount({ server, invite, name });
//
// How the core reports failures. Each style has its own use; new code
// follows the same rule:
//
// - An exception with `code` (AccountError, ChatError, KeyError; WireError
//   inside wire.js and box.js) when a call cannot do what was asked: bad
//   input, the wrong state, or a refusal that ends the request. The facade
//   throws these, and the interface shows them by their code.
// - A result object for an outcome the caller is expected to handle and
//   that is not a mistake: `{ok: true, ...}` or `{err: code}` from writes
//   that are queued and tried again (BoxManager.put, Account.change and so
//   the facade's setName and setInvite: with a transient code the change
//   stays queued and is stored later); the server's final frame
//   (`{t: 'ok'}` or `{t: 'err', code}`) from BoxManager.get, del and
//   request, and from setPush and here; `{status}` from downloadFile.
// - A string where one word is the whole answer: BoxManager.sync resolves
//   'ok', 'gone', 'error' or a WireError code; connection statuses.
// - Work in the background (receiving, the send queue, uploads, a change
//   of the master secret going on after a reconnection) has no caller to
//   throw to: it reports through the 'warning' and 'error' events.

import { BoxManager, TRANSIENT } from './box.js';
import { realClock } from './wire.js';

const QUEUED = Symbol('queued');
// refusals after which the work stays pending and is tried again (a full
// quota, a disabled invite code)
const RETRIED = new Set(['limit', 'invite']);
import { Account, AccountError } from './account.js';
import { MasterChange, FollowUp } from './master.js';
import { Chats } from './chats.js';
import { ANSWERABLE, MAX_TITLE, MAX_GROUP_TITLE } from './messages.js';
import * as invitations from './invitations.js';
import { Files, MemoryFileStore, safeFileName, sniffMedia, PART_SIZE } from './files.js';
import { AutoDownload } from './autodownload.js';
import { Archives } from './archives.js';
import { MemoryStorage, Access } from './db.js';
import { isValidAddress, parseKey } from './keys.js';
import { normaliseInvite } from './crypto.js';
import { unb64u, bytesEqual } from './json.js';
import { qualify, emojiGroups } from './emoji.js';

// for the user interface, which imports the core only through this module
export { safeFileName, sniffMedia, normaliseInvite, isValidAddress, unb64u, PART_SIZE, MAX_TITLE, MAX_GROUP_TITLE, ANSWERABLE, qualify, emojiGroups };

export class Client {
  /**
   * Opens the client over a storage and a file store, and signs in with
   * the account kept there, if any.
   * opts: {storage, fileStore, WebSocket, clock, timing, log}
   */
  static async open(opts = {}) {
    const c = new Client(opts);
    await c._load();
    return c;
  }

  constructor(opts) {
    this.opts = opts;
    this.db = opts.storage || new MemoryStorage();
    this.fileStore = opts.fileStore || new MemoryFileStore();
    this.clock = opts.clock || realClock;
    this.listeners = new Map();
    this.statuses = new Map();
    this.autoOn = false; // automatic downloads, as the interface last set them
    this.auto = null;
    // the automatic downloads follow new file messages and changed chats
    this.on('message', ({ chatId, message }) => this.auto?.message(chatId, message));
    this.on('messages-changed', ({ chatId }) => this.auto?.rescan(chatId));
    this._reset();
  }

  _reset() {
    this.boxes = new BoxManager({
      WebSocket: this.opts.WebSocket, clock: this.clock, timing: this.opts.timing, log: this.opts.log,
      onStatus: (server, status) => this._onStatus(server, status),
      onRefused: (server) => this._onRefused(server),
      onNewerServer: (server) => this._newerVersion(server),
      onNotStored: (e) => this.emit('warning', { code: 'not-stored', message: `new records cannot be stored on this device: ${e?.message || e}` }),
    });
    // The parts of the core share this one object and read its fields when
    // they need them, never keeping a copy, since some fields change:
    // - boxes, db, fileStore, clock, emit, newerVersion: fixed until sign-out, when
    //   _reset() makes a new ctx; db and fileStore stop working then, and
    //   events of the old ctx are dropped;
    // - account: the Account in use. Set by _attach() (sign-in, load) and
    //   replaced only by FollowUp.switchTo() in master.js, when a change of
    //   the master secret or continueAccount() moves this device to the
    //   account that continues the old one;
    // - chats, files: set by _attach() only; they live as long as the ctx,
    //   across a switch of the account;
    // - archives: fixed until sign-out, like boxes.
    this.access = [new Access(this.db), new Access(this.fileStore)];
    const [db, fileStore] = this.access.map((a) => a.store);
    const ctx = { boxes: this.boxes, db, fileStore, clock: this.clock,
      emit: (e, d) => { if (this.ctx === ctx) this.emit(e, d); }, newerVersion: (server) => this._newerVersion(server),
      account: null, chats: null, files: null, archives: null };
    this.ctx = ctx;
    this.ctx.archives = new Archives(this.ctx);
    this.master = null;   // a change of the master secret in progress
    this.followUp = new FollowUp(this.ctx);
  }

  get account() { return this.ctx.account; }
  get chats() { return this.ctx.chats; }
  get files() { return this.ctx.files; }
  get archives() { return this.ctx.archives; }

  // ---- events ----------------------------------------------------------

  /**
   * Events: 'message' {chatId, message}, 'sent' {chatId, id, seq},
   * 'messages-changed' {chatId}, 'chats-changed' {chatId?},
   * 'invitation' {chatId, seq, title}, 'transfer' {...}, 'status' {server, status},
   * 'archives-changed' {id?},
   * 'account' {state}, 'master-change' {reason, phase, ...},
   * 'warning' {code, message, ...}, 'error' {code, message, ...}.
   */
  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) { this.listeners.get(event)?.delete(fn); }

  emit(event, data) {
    // The listeners at the start, minus those removed meanwhile: a listener
    // that re-renders its screen removes itself and adds a new one, which a
    // live Set would visit in the same loop, forever.
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      if (!set.has(fn)) continue;
      try { fn(data); } catch (e) { console.error(e); }
    }
  }

  _onStatus(server, status) {
    this.statuses.set(server, status);
    this.emit('status', { server, status });
    if (status === 'open') {
      this.account?.resume();
      this.master?.resume();
      this.chats?.resume();
      this.files?.resume();
      this.auto?.opened(server);
    }
  }

  /**
   * Something from a newer protocol version was met (draft, "Reader
   * Rules": a client SHOULD suggest checking for an update). Said once
   * per run, as a warning the interface shows.
   */
  _newerVersion(server) {
    if (this.toldNewer) return;
    this.toldNewer = true;
    this.emit('warning', { code: 'newer-version', server, message: 'a newer version of Freesia is out' });
  }

  _onRefused(server) {
    this.emit('warning', { code: 'server-refused', server,
      message: 'the server no longer accepts this device; it will not be contacted until you retry' });
    // draft "Keepalive and Reconnection": as after a `notfound` for the account box
    if (this.account && server === this.account.server && !this.account.stopped) this.account.stop('refused');
  }

  // ---- account -----------------------------------------------------------

  get signedIn() { return !!(this.account && this.account.current && !this.account.stopped); }

  async _load() {
    const acc = await Account.load(this.ctx);
    if (!acc) return;
    await this._attach(acc);
    await this.followUp.load();
    this.master = await MasterChange.load(this.ctx, this.followUp);
    this.master?.resume();
  }

  async _attach(acc) {
    this.ctx.account = acc;
    this.ctx.chats = new Chats(this.ctx);
    this.ctx.files = new Files(this.ctx);
    this.auto?.close();
    this.auto = new AutoDownload(this.ctx);
    acc.onChange(() => this.chats.reconcile());
    await this.chats.init();
    this.files.resume();
    // chats deleted before their history became an archive (plan 3.8)
    this.archives.keepAllDeleted().catch((e) => this.emit('error', { code: 'archive', message: String(e?.message || e) }));
    this.auto.set(this.autoOn);
    this.emit('chats-changed', {});
  }

  _requireSignedOut() {
    if (this.account) throw new AccountError('signed-in', 'already signed in; sign out first');
  }

  _require() {
    if (!this.account) throw new AccountError('signed-out', 'not signed in');
  }

  /**
   * Creates an account on a server with an invite code. The UI must then
   * make the user save accountKeyText() (masked, with a Copy button).
   */
  async createAccount({ server, invite, name }) {
    this._requireSignedOut();
    // Saving the key is a step the user must not skip (plan 5.4): the
    // mark is set before the account exists, so a reload at any point
    // after it shows the key again; the interface clears it.
    await this.setLocal('keyUnsaved', true);
    const acc = await Account.create(this.ctx, { server, invite, name });
    await this._attach(acc);
    return { keyText: acc.keyText() };
  }

  /** Signs in with an account key text. */
  async signIn(keyText) {
    this._requireSignedOut();
    try {
      const acc = await Account.signIn(this.ctx, keyText);
      await this._attach(acc);
      await this.setLocal('keyUnsaved', false); // signing in took the key
    } catch (e) {
      this.close();
      this._reset();
      throw e;
    }
  }

  /**
   * The state of the account on this device: stopped (null, 'moved',
   * 'gone', 'recreated' or 'refused'), inviteRefused (a write to the account
   * box was refused with `invite`), masterLeaked (a blob with the highest
   * possible `rev` was found: the master secret has leaked; true until the
   * key is changed), masterChange (see masterChange()),
   * restore (see restoreOffer()) and leakChecklist (true while there are
   * chats to replace after a leak).
   */
  accountState() {
    const a = this.account;
    return {
      // closed by a change of this device, which goes on; without one the
      // account has no box any more
      stopped: a?.stopped === 'closed' ? ((this.masterChange()?.reason ?? 'recreate') !== 'recreate' ? null : 'gone') : a?.stopped ?? null,
      inviteRefused: !!a?.inviteRefused,
      masterLeaked: !!a?.leaked,
      masterChange: this.masterChange(),
      restore: this.followUp.offer.length > 0,
      leakChecklist: !!this.followUp.leak,
    };
  }

  /**
   * Changes the master secret (draft "Changing the Master Secret").
   * reason: 'leak' (the key may have leaked), 'invite' (the account box's
   * invite code was disabled: a move to a new account box, `invite`
   * required), or 'recreate' (only for a stopped account: a new account box
   * from this device's copy of the blob; `leaked` when neither the user nor
   * the operator deleted the box). invite: a new code from the operator, if
   * the user has one. Resolves with the change's view; phase 'save' means
   * the UI must now make the user save `keyText`, then call
   * confirmMasterSaved(). Throws AccountError `invite` or `limit` when the
   * new box could not be created: nothing changed.
   */
  async changeMaster({ reason = 'leak', invite, leaked = false } = {}) {
    this._require();
    if (reason === 'recreate' && this.account.stopped) {
      await this._settle();
      await this._giveUpChange();
      await this._endChange();
    }
    if (this.master && !this.master.finished) throw new AccountError('busy', 'a change of the account key is in progress');
    if (reason === 'recreate') {
      if (!this.account.stopped) throw new AccountError('not-stopped', 'the account is in use');
    } else if (this.account.stopped || !this.account.current) {
      throw new AccountError('stopped', 'the account is not in use');
    }
    if (reason === 'invite' && !invite) throw new AccountError('invite', 'a new invite code is needed');
    const mc = await MasterChange.start(this.ctx, this.account, {
      reason, invite, leaked: reason === 'leak' || (reason === 'recreate' && !!leaked),
    }, this.followUp);
    this.master = mc;
    try {
      return await mc.run();
    } catch (e) {
      this.master = null;
      throw e;
    }
  }

  /**
   * The change of the master secret in progress, or null:
   * {reason, phase: 'copy' | 'save' | 'close' | 'ask' | 'delete', keyText,
   * invite, error}. 'save': show keyText until the user has saved it;
   * 'ask': ask whether another device of the user has made a new key.
   */
  masterChange() {
    if (!this.master || this.master.finished) return null;
    return this.master.view();
  }

  /**
   * Before a stopped account starts over, with the current key or a new
   * account box: lets a step of a change of the key under way end, and
   * tries a server again that refused this device, as it does when its
   * boxes there are gone.
   */
  async _settle() {
    if (!this.account?.stopped) return;
    await this.master?.running?.catch(() => {}); // it reports its own failures
    if (this.account.stopped) this.boxes.retry(this.account.server);
  }

  /** Gives up the change that waits on this device, unless its new account is the one in use already. */
  async _giveUpChange() {
    await this._settle(); // a step may have begun since
    const mc = this.master;
    if (!mc || mc.finished || mc.s.switched) return;
    await mc.abandon();
    this.master = null;
  }

  /** Ends the change whose new account is in use: only the old account box is left to delete, tried once more. */
  async _endChange() {
    const mc = this.master;
    if (!mc || mc.finished || !mc.s.switched) return;
    await mc.run().catch(() => {});
    if (!mc.finished) await mc.leaveOld();
    this.boxes.retry(this.account.server); // the try may have been refused
  }

  /** The user has saved the new account key: the old box is closed and deleted. */
  async confirmMasterSaved() {
    const mc = this._master();
    const v = await mc.confirmSaved();
    return mc.finished ? null : v;
  }

  /** The answer to the 'ask' phase: has another device of the user made a new key? */
  async answerMasterChange(anotherDevice) {
    const mc = this._master();
    const v = await mc.answer(!!anotherDevice);
    return mc.finished ? null : v;
  }

  /** Gives up a change before the old box is closed (phases 'copy', 'save', 'ask'). */
  async cancelMasterChange() {
    const mc = this._master();
    await mc.cancel();
    this.master = null;
  }

  /** Tries the steps of a waiting change again now. */
  async retryMasterChange() {
    const mc = this._master();
    const v = await mc.run();
    return mc.finished ? null : v;
  }

  /** Whether `text` is the key of the account in use. */
  _ownKey(text) {
    try { return bytesEqual(parseKey(text).secret, this.account.secret); } catch { return false; }
  }

  _master() {
    if (!this.master || this.master.finished) throw new AccountError('nochange', 'no change of the account key in progress');
    return this.master;
  }

  /**
   * Signs in to the account that continues a stopped one, without erasing
   * this device's chats (draft "Changing the Master Secret"). The account
   * continues the old one when its blob holds an entry with the `secret`
   * and `me` of an entry in this device's last blob: then this device's
   * unstored changes are applied to it, and restoreOffer() lists the old
   * entries it lacks. Otherwise nothing changes and {continues: false} is
   * returned, unless `other` is true: then this device's data is erased
   * and the key is signed in to as a new account. {ask: true} comes with
   * the key this device made itself in a change that waits: ask whether
   * another device has made a new key, then call answerMasterChange().
   */
  async continueAccount(keyText, { other = false } = {}) {
    await this._settle();
    if (this.account?.stopped && this.masterChange() && this.master.made(keyText)) {
      // the key this device made itself, so the user has it: its change goes
      // on. Whether another device made one meanwhile only the user knows:
      // taking "no" for granted would split the account in two.
      if (this.masterChange().phase === 'save') await this.confirmMasterSaved();
      if (this.masterChange()?.phase === 'ask') return { continues: false, ask: true };
      if (!this.account.stopped) return { continues: true, restore: this.restoreOffer() };
      if (this.masterChange()) throw new AccountError('unreachable', 'the server cannot be reached');
      throw new AccountError('moved', 'another device has changed the key since');
    }
    if (this.account && [null, 'refused'].includes(this.account.stopped) && this._ownKey(keyText)) {
      // the same account: tried again, not signed in to beside itself
      this.retryAccount();
      await this.boxes.sync(this.account.box);
      if (this.account.stopped) throw new AccountError('refused', 'the server did not accept the key');
      return { continues: true, restore: this.restoreOffer() };
    }
    if ((this.account?.stopped ?? 'closed') === 'closed' && this.masterChange()) throw new AccountError('busy', 'a change of the account key is in progress');
    const r = await this.followUp.continueAccount(keyText, () => this._giveUpChange());
    if (r.continues || !other) return r;
    await this.signOut();
    await this.signIn(keyText);
    return { continues: false, signedIn: true };
  }

  /**
   * Entries of the previous blob that the account in use lacks, offered to
   * be added back unchanged: [{secret, kind, title, left}]. Members of a
   * group know its secret, so show them to the user and add only what the
   * user agrees to.
   */
  restoreOffer() { return this.followUp.restoreOffer(); }

  /** Adds the chosen entries of restoreOffer() back, unchanged; the offer ends. */
  restoreEntries(secrets) { this._require(); return this.followUp.restoreEntries(secrets); }

  /** Ends the offer of restoreOffer() without adding anything. */
  dismissRestore() { return this.followUp.dismissRestore(); }

  /** Follows the account box again after the server refused this device. */
  retryAccount() {
    this._require();
    this.boxes.retry(this.account.server);
    return this.account.restart();
  }

  /**
   * After a change of the master secret because of a leak: the chats to
   * replace (draft "Changing the Master Secret"). Direct chats: replace
   * each or hide it, deleted ones included; groups: recreate each. Chats
   * made after the change are not listed. Returns null when there is no
   * such list, else {direct: [{chatId, title, done, state}], groups: [...]}
   * with state 'todo', 'replaced', 'hidden', 'recreated', 'left' or 'deleted'.
   */
  leakChecklist() { this._require(); return this.followUp.leakChecklist(); }

  /** Closes the list of leakChecklist(). */
  dismissLeakChecklist() { return this.followUp.dismissLeakChecklist(); }

  /** The account key as text: show it masked, offer Copy. */
  accountKeyText() { this._require(); return this.account.keyText(); }

  profile() {
    this._require();
    return { name: this.account.name, invite: this.account.invite, server: this.account.server };
  }

  async setName(name) { this._require(); return this._soon(this.account.setName(name), () => ({ err: 'queued' })); }
  async setInvite(code) { this._require(); return this.account.setInvite(code); }

  /**
   * What the user waits for that needs the account's server (a name, a
   * contact's name, a new contact) answers within `timing.answerWait`
   * (10 s): after it the work goes on by itself and finishes once the
   * server can be reached, and the call says so with `queued`, thrown or
   * returned by `late()`. Offline, a button would spin for as long. What
   * fails after that (a refusal, a returned `{err}`) is the warning
   * `not-done`, with the failure's code as `cause`.
   */
  _soon(work, late = null, queued = {}) {
    const ms = this.opts.timing?.answerWait ?? 10000;
    let timer;
    const wait = new Promise((resolve) => { timer = this.clock.setTimeout(() => resolve(QUEUED), ms); });
    return Promise.race([work, wait]).then((r) => {
      if (r !== QUEUED) return r;
      // a transient failure (sign-out closed the connections, one was
      // lost) leaves the work queued or pending, resumed later: not told;
      // a refusal the work is tried again after (RETRIED) is told once,
      // with `retried`
      // (`final`: the work was given up, which the user is told even so)
      const failed = (code, message, final) => {
        if (TRANSIENT.has(code) && !final) return;
        this.emit('warning', { code: 'not-done', cause: code || 'error', message: message || code, ...(RETRIED.has(code) && { retried: true }) });
      };
      work.then((x) => { if (x?.err) failed(x.err); }, (e) => failed(e?.code, e?.message || String(e), e?.final));
      if (late) return late();
      throw Object.assign(new AccountError('queued', 'the server cannot be reached now; this is done once it can'), queued);
    }).finally(() => this.clock.clearTimeout(timer));
  }

  /** Connection status per server: 'idle' | 'connecting' | 'open' | 'waiting' | 'refused'. */
  status() { return Object.fromEntries(this.statuses); }

  /** Whether the account's own server cannot be reached now; a contact's server being down is not the user's connection. */
  offline() { return !!this.account && ['waiting', 'connecting'].includes(this.boxes.status(this.account.server)); }

  /** Tries a server again after it refused this device. */
  retryServer(server) { this.boxes.retry(server); }

  /** The network is back or the app is on screen again: a lost connection is tried again within about a second, not after the whole delay. */
  wake() { this.boxes.wake(); }

  /** Closes connections (the app goes to the background); they reopen when needed. */
  pause() { this.boxes.dropAll(); }

  /** Erases the master secret and all local data on this device. */
  async signOut() {
    this._stop();
    await this.archives.close();
    // whatever still runs (a download, records being processed) must not
    // write after the stores are cleared, nor into the next account's
    await Promise.all(this.access.map((a) => a.end()));
    await this.db.clear();
    for (const k of await this.fileStore.keys()) await this.fileStore.delete(k);
    this._reset();
    this.emit('account', { state: 'signed-out' });
  }

  /** Shuts the client down without erasing anything. */
  close() {
    this._stop();
    for (const a of this.access) a.end();
  }

  /** Closes the connections and stops the timers of the account in use. */
  _stop() {
    this.boxes.closeAll();
    this.account?.close();
    this.chats?.close();
    this.files?.close();
    this.auto?.close();
    this.auto = null;
  }

  // ---- chats -----------------------------------------------------------

  listChats() { this._require(); return this.chats.list(); }

  getChat(chatId) { this._require(); return this.chats.chatView(this.chats.get(chatId)); }

  /** Messages of a chat, oldest first; the newest `limit` (and uploads), those before `before`, or those after `after`. */
  async messages(chatId, opts = {}) {
    this._require();
    const out = await this.chats.messages(chatId, opts);
    if (opts.before === undefined && opts.after === undefined) out.push(...await this.files.uploads(chatId));
    return out;
  }

  /** One stored message of a chat, as messages() gives it, or null. */
  message(chatId, seq) { this._require(); return this.chats.message(chatId, seq); }

  markRead(chatId) { this._require(); return this.chats.markRead(chatId); }

  /**
   * Creates a direct chat; returns {chatId, keyText} for the other person.
   * `archive`: an imported history to attach to the new chat (the one a
   * replaced chat kept). Answered with `queued`, the error carries the
   * chatId: the chat is on this device and is made once the server can
   * be reached, the archive attached already.
   */
  newContact({ title, via = 'scan', replaces, archive } = {}) {
    this._require();
    const queued = {};
    const stored = async (chatId) => {
      queued.chatId = chatId;
      if (archive) await this.archives.attach(chatId, archive);
    };
    return this._soon(this.chats.newContact({ title, via, replaces, stored }), null, queued);
  }

  /** What a key is before adding it (kind, existing chat, which chat it replaces). */
  inspectKey(keyText) { this._require(); return this.chats.inspectKey(keyText); }

  /** Adds a contact (or joins a group) from a key text. */
  addContact({ keyText, title, via = 'text', acceptReplace = false }) {
    this._require();
    // offline it answers `queued` after a while; the key is kept and added once the server can be reached
    return this._soon(this.chats.addContact({ keyText, title, via, acceptReplace }));
  }

  /** The key of a chat, only while the other side has not written its hello (direct chats). */
  chatKeyText(chatId) { this._require(); return this.chats.chatKeyText(chatId); }
  keyGivenAsText(chatId) { this._require(); return this.chats.keyGivenAsText(chatId); }

  send(chatId, text) { this._require(); return this.chats.send(chatId, text); }

  /** Answers message `id` with a text: a reply, or with `fragment`, a part of the message's text, a quote. */
  answer(chatId, id, text, opts) { this._require(); return this.chats.answer(chatId, id, text, opts); }

  /** Puts an emoji on message `id`, or takes the user's own back with `on` false; null when nothing changes. */
  react(chatId, id, emoji, on = true) { this._require(); return this.chats.react(chatId, id, emoji, on); }

  /** Sends a file: {data: Uint8Array|Blob|File, name, mime, thumb?: Uint8Array JPEG}. */
  sendFile(chatId, file) { this._require(); return this.files.send(chatId, file); }

  /** Downloads and verifies the file of a file message; returns {status, key}. */
  downloadFile(chatId, seq) { this._require(); return this.files.download(chatId, seq); }

  /**
   * Turns automatic downloads on or off on this device (plan 5.8): while
   * on, every file this device does not have is downloaded, newest first,
   * one at a time, except files whose space was freed and files found
   * missing or damaged. Off by default in the core; the PWA passes its
   * setting (on unless turned off), and false while it is in the
   * background. Turning them off starts no new download; one running
   * finishes. A file that does not fit gives the warning `storage-full`
   * once; only smaller files are taken for a day after that.
   */
  setAutoDownload(on) {
    this.autoOn = !!on;
    this.auto?.set(this.autoOn);
  }

  /** Reads bytes of a stored file (after downloadFile returned 'complete'). */
  readFile(key, offset = 0, length = Infinity) {
    return this.fileStore.size(key).then((size) => this.fileStore.read(key, offset, Math.min(length, size - offset)));
  }

  /** A stored file as a Blob that is read from disk as it is used: a large one never sits in memory whole. */
  async fileBlob(key) {
    const blob = await this.fileStore.blob(key);
    if (!blob) throw new Error('no such file');
    return blob;
  }

  /** Deletes this device's copies of the chat's files the server still holds; resolves with the number of files kept because it does not. */
  freeFileSpace(chatId) { this._require(); return this._freed(this.files.freeSpace(chatId)); }
  freeAllFileSpace() { this._require(); return this._freed(this.files.freeAllSpace()); }

  /** The user freed space: files that did not fit are tried again the next time the app starts. */
  async _freed(done) {
    try {
      return await done;
    } finally {
      await this.auto?.spaceFreed().catch(() => {}); // at worst they wait a day
    }
  }

  /** {running, done, total} (parts) of a file's download, running or interrupted; null if none. */
  downloadState(file) { this._require(); return this.files.downloadState(file); }

  /** Downloads the chat's files that are not on this device, freed ones included; returns how many. */
  downloadAllFiles(chatId) { this._require(); return this.files.downloadAll(chatId); }

  /** Deletes the chat's files on the server for every participant; the file messages stay. */
  deleteServerFiles(chatId) { this._require(); return this.files.deleteOnServer(chatId); }

  /** Renames a contact (a direct chat): its title in the blob, seen only on the user's devices. */
  renameContact(chatId, title) { this._require(); return this._soon(this.chats.renameContact(chatId, title)); }
  hide(chatId) { this._require(); return this._soon(this.chats.hide(chatId)); }
  leave(chatId) { this._require(); return this._soon(this.chats.leave(chatId)); }
  /** What was not sent because somebody deleted its chat (chats.js). */
  unsent() { this._require(); return this.chats.unsent(); }
  seenUnsent(chatId) { this._require(); return this.chats.seenUnsent(chatId); }
  /** Deletes a chat; a chat still being made is deleted with the boxes it made, and offline that answers `queued` (`_soon`). */
  deleteChat(chatId) {
    this._require();
    const pending = !!this.chats.get(chatId).rec.pending;
    const done = this.chats.deleteChat(chatId);
    return pending ? this._soon(done) : done;
  }
  cancelPending(chatId) { this._require(); return this.chats.cancelPending(chatId); }
  /** Drops a queued message or an upload that failed. */
  async discardQueued(id) {
    this._require();
    await this.chats.discardQueued(id);
    await this.files.discard(id);
  }

  // ---- groups ----------------------------------------------------------

  /** Makes a group; offline it answers `queued` carrying `chatId` (as newContact), and the group is made once the server can be reached. */
  createGroup(title) {
    this._require();
    const queued = {};
    return this._soon(this.chats.createGroup(title, { stored: (chatId) => { queued.chatId = chatId; } }), null, queued);
  }
  renameGroup(chatId, title) { this._require(); return this.chats.renameGroup(chatId, title); }
  inviteToGroup(groupId, contactChatId) { this._require(); return invitations.inviteToGroup(this.chats, groupId, contactChatId); }
  groupKeyText(groupId) { this._require(); return this.chats.chatKeyText(groupId); }
  members(groupId) { this._require(); return this.chats.members(groupId); }
  /** The chat's picture as an SVG string (js/avatar.js). */
  avatar(chatId) { this._require(); return this.chats.avatar(chatId); }
  /** A group member's picture as an SVG string, by the member's `from`. */
  memberAvatar(groupId, from) { this._require(); return this.chats.memberAvatar(groupId, from); }
  pendingInvitations() { this._require(); return invitations.pendingInvitations(this.chats); }
  /** Joins the group of an invitation; offline it answers `queued`, and the group is joined once its server can be reached. */
  acceptInvitation(id) { this._require(); return this._soon(invitations.acceptInvitation(this.chats, id)); }
  declineInvitation(id) { this._require(); return invitations.declineInvitation(this.chats, id); }
  /** Recreates a group; offline it answers `queued` carrying the new group's `chatId` (as createGroup). */
  recreateGroup(groupId, opts) {
    this._require();
    const queued = {};
    return this._soon(invitations.recreateGroup(this.chats, groupId, { ...opts, stored: (chatId) => { queued.chatId = chatId; } }), null, queued);
  }
  forwardTargets(groupId) { this._require(); return invitations.forwardTargets(this.chats, groupId); }
  forwardInvitation(groupId, contactIds) { this._require(); return invitations.forwardInvitation(this.chats, groupId, contactIds); }

  // ---- push ------------------------------------------------------------

  /** The VAPID key a server sent in `hi` (base64url), or null (push off, or not connected yet). */
  vapidKey(server) { return this.boxes.vapid(server); }

  /**
   * Whether notifications may be offered for chats on the server: not
   * once it said `hi` without `vapid` (plan 4.5). Until it answers, they are.
   */
  pushOffered(server) { return !this.boxes.pushOff(server); }

  /** Turns notifications for a chat on or off on this device. */
  setPush(chatId, endpoint, on = true) { this._require(); return this.chats.setPush(chatId, endpoint, on); }

  /**
   * Sends `here` with this device's push endpoint on the connection to a
   * server open now: while it stays open, the server sends no pushes to
   * the endpoint. Never queued for, or sent again on, another connection.
   * Resolves with the server's final frame; `lost` if none is open.
   */
  here(server, endpoint) { this._require(); return this.boxes.here(server, endpoint); }

  /** A value the interface keeps on this device, such as push settings; erased on sign-out. */
  getLocal(name) { return this.db.kvGet('ui:' + name); }
  setLocal(name, value) { return this.db.kvSet('ui:' + name, value); }

  /** Contacts: direct chats neither hidden nor replaced. */
  contacts() {
    this._require();
    return this.chats.contacts().map((c) => ({ chatId: c.id, title: c.title }));
  }

  /** Searches message texts and file names on this device. */
  search(query, opts) { this._require(); return this.chats.search(query, opts); }

  // ---- archives (plan 3.8) --------------------------------------------

  /**
   * The history of a chat as an export file, {name, blob} (and `text` for
   * the JSON): plaintext, so the interface warns that whoever gets the
   * file can read it. opts: {files}: a ZIP with the files on this device.
   */
  exportChat(chatId, opts) { this._require(); return this.archives.exportChat(chatId, opts); }

  /** What an export with files would hold: {files, bytes} of the chat's files on this device. */
  exportSize(chatId) { this._require(); return this.archives.exportSize(chatId); }

  /** Imports an export file (a File, JSON or ZIP, or the JSON's text) as a read-only archive on this device; throws ArchiveError. */
  importHistory(file) { this._require(); return this.archives.importHistory(file); }

  /** Keeps the history of a chat on this device as an archive, its files moved into it (the old chat after a replacement). */
  archiveChat(chatId) { this._require(); return this.archives.archiveChat(chatId); }

  /** The archives on this device: [{id, title, kind, exported, imported, deleted, count, attachedTo, chat}]. */
  listArchives() { this._require(); return this.archives.archives(); }

  /** Messages of an archive, oldest first; the last `limit`, or those before index `before`. */
  archiveMessages(id, opts) { this._require(); return this.archives.messages(id, opts); }

  /** The archive attached to a chat, or null. */
  chatArchive(chatId) { this._require(); return this.archives.ofChat(chatId); }

  /** Shows an archive above a chat's first message, on this device only. */
  attachArchive(chatId, id) { this._require(); return this.archives.attach(chatId, id); }
  detachArchive(chatId) { this._require(); return this.archives.detach(chatId); }
  deleteArchive(id) { this._require(); return this._freed(this.archives.remove(id)); }
}

