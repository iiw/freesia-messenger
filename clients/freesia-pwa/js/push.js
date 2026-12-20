// Web Push for the browser client (draft "Push Notifications", plan 5.6).
//
// Each server has its own VAPID key and a service worker registration
// holds one push subscription, so sw.js is registered once per server
// under its own scope, push/<hash of the server address>/. The client then
// sends `push` for the messages box of every chat with notifications on
// this device, `push` with off: true when they are turned off or the chat
// is left, and `here` on every accepted connection while the app is on
// screen: when the connection opens, or later, as soon as the app is
// visible, notifications are allowed and the server's subscription exists.
// A connection that stays open on screen without `here` gets the user's
// own messages pushed back to this device.

import { H } from './crypto.js';
import { utf8, hex, b64u, unb64u } from './json.js';

const OFF_KEY = 'push-off'; // chat ids with notifications off on this device
const SENT_KEY = 'push-sent'; // {chatId: endpoint} pushes the server accepted
// {chatId: {endpoint, want, until}} pushes the server refused: not sent
// again with that endpoint before `until` (ms), or ever when it is null
// (draft "Push Notifications", "Client")
const REFUSED_KEY = 'push-refused';
// A server deletes a subscription that its push service turns down, and one
// restored from a backup may lack some; neither tells the client. So a push
// the server has accepted is sent again once in each run of the app, and in
// a long run after this time (ms): otherwise the chat's switch would say
// "on" while nothing comes.
const RENEW_MS = 24 * 3600 * 1000;

function waitActive(reg) {
  if (reg.active) return Promise.resolve();
  const w = reg.installing || reg.waiting;
  return new Promise((resolve) => {
    if (!w) return resolve();
    w.addEventListener('statechange', () => { if (w.state === 'activated' || w.state === 'redundant') resolve(); });
  });
}

/** How long the user waits for the servers when turning notifications on or off. */
const USER_WAIT_MS = 3000;
const DAY_MS = 24 * 3600 * 1000;

export class Push {
  /**
   * client: the Client facade. swURL: URL of sw.js.
   */
  constructor(client, swURL) {
    this.client = client;
    this.swURL = swURL;
    this.subs = new Map(); // server -> PushSubscription
    this.keys = new Map(); // server -> the VAPID key of subs.get(server)
    this.conns = new Map(); // server -> {here} for its open connection
    this.renewed = new Map(); // chatId -> when the server last accepted its push in this run
    this.visible = document.visibilityState === 'visible';
    this.preparing = new Map(); // server -> its _prepare running now
    this.busy = null;
    this.asked = new Set(); // chats turned on by the user, whose refusal a running sync must forget
    this.offListeners = new Set();
  }

  /** Whether this browser can receive pushes at all. */
  static supported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }

  permission() { return Push.supported() ? Notification.permission : 'denied'; }

  /** Starts following connection states; call once after sign-in. */
  start() {
    if (!Push.supported()) return;
    this.stopStatus = this.client.on('status', ({ server, status }) => {
      // Each connection gets its own entry, so `here` goes once to each.
      if (status === 'open') {
        this.conns.set(server, { here: false });
        this._onOpen(server);
      } else this.conns.delete(server);
    });
    // connections opened before push started (sign-in, account creation)
    for (const [server, status] of Object.entries(this.client.status())) {
      if (status === 'open') this.conns.set(server, { here: false });
    }
    this.stopChats = this.client.on('chats-changed', () => this.sync());
    // the service worker saw the browser renew a subscription (sw.js)
    navigator.serviceWorker.addEventListener('message', this._onWorker = (e) => {
      if (e.data?.t === 'push-renewed') this.sync();
    });
    document.addEventListener('visibilitychange', this._onVisibility = () => {
      this.visible = document.visibilityState === 'visible';
      if (this.visible) {
        // A connection may have opened while the app was in the background.
        this._hereAll();
        return;
      }
      // Connections that sent `here` must not stay open in the background,
      // or the device gets no pushes; they reopen without `here` if needed.
      if (this.subs.size) this.client.pause();
    });
    if (this.permission() === 'granted') this.sync();
  }

  stop() {
    this.stopStatus?.();
    this.stopChats?.();
    if (this._onVisibility) document.removeEventListener('visibilitychange', this._onVisibility);
    if (this._onWorker) navigator.serviceWorker.removeEventListener('message', this._onWorker);
    this.conns.clear();
    this.renewed.clear();
    clearTimeout(this.wakeTimer);
  }

  /** Asks for permission (on a user gesture) and subscribes. */
  async enable() {
    if (!Push.supported()) return 'unsupported';
    const p = await Notification.requestPermission();
    if (p === 'granted') await this._syncBriefly();
    return p;
  }

  /**
   * sync(), waited for at most a few seconds: the user waits for the
   * switch, and a server that does not answer gets its pushes later.
   */
  _syncBriefly() {
    let timer;
    return Promise.race([this.sync(), new Promise((r) => { timer = setTimeout(r, USER_WAIT_MS); })]).finally(() => clearTimeout(timer));
  }

  async offSet() { return new Set((await this.client.getLocal(OFF_KEY)) || []); }

  async isOn(chatId) { return this.permission() === 'granted' && !(await this.offSet()).has(chatId); }

  /** Turns notifications for one chat on or off on this device. */
  async setChat(chatId, on) {
    const off = await this.offSet();
    if (on) off.delete(chatId);
    else off.add(chatId);
    await this.client.setLocal(OFF_KEY, [...off]);
    if (on) {
      // the user asks again: a refusal of this chat's push no longer holds
      this.asked.add(chatId);
      const refused = (await this.client.getLocal(REFUSED_KEY)) || {};
      delete refused[chatId];
      await this.client.setLocal(REFUSED_KEY, refused);
    }
    for (const fn of this.offListeners) fn(off);
    await this._syncBriefly();
  }

  /** Calls fn(set of chat ids) when a chat's switch changes; returns an unsubscribe. */
  onOffChange(fn) {
    this.offListeners.add(fn);
    return () => this.offListeners.delete(fn);
  }

  _scope(server) {
    return new URL(`push/${hex(H(utf8(server), 16))}/`, this.swURL).href;
  }

  _vapid(server) {
    return this.client.vapidKey(server); // null: not connected yet, or push off on the server
  }

  /** The subscription for a server, made or renewed as needed. */
  async _subscription(server, vapid) {
    const reg = await navigator.serviceWorker.register(this.swURL, { scope: this._scope(server) });
    await waitActive(reg);
    // register() does not check an existing registration for a new sw.js,
    // and no page ever opens under this scope, so the worker that shows
    // the notifications would keep its first version. Check once per load;
    // with no pages to wait for, a new worker takes over at once.
    this.checked ??= new Set();
    if (!this.checked.has(reg.scope)) {
      this.checked.add(reg.scope);
      reg.update().catch(() => {}); // best effort: checked again on the next load
    }
    let sub = await reg.pushManager.getSubscription();
    const key = unb64u(vapid, 65);
    if (sub && sub.options?.applicationServerKey) {
      const have = new Uint8Array(sub.options.applicationServerKey);
      if (b64u(have) !== vapid) {
        // The server's key changed: replace the subscription. Best effort:
        // the old one is useless to the server either way.
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    return sub;
  }

  /**
   * Gets the subscription for a server and sends `here` there. Resolves
   * with the endpoint; with null when not connected yet, when push is off
   * on the server, and when the subscription fails, so that one server's
   * bad key does not stop the notifications of the others.
   */
  _prepare(server) {
    const running = this.preparing.get(server);
    if (running) return running;
    const p = (async () => {
      const vapid = this._vapid(server);
      if (!vapid) return null;
      const sub = await this._subscription(server, vapid);
      this.subs.set(server, sub);
      this.keys.set(server, vapid);
      this._here(server);
      return sub.endpoint;
    })().catch((e) => { console.warn('push', e); return null; }).finally(() => this.preparing.delete(server));
    this.preparing.set(server, p);
    return p;
  }

  /** Brings the server's push subscriptions in line with the chats. */
  sync() {
    if (this.permission() !== 'granted' || !this.client.signedIn) return Promise.resolve();
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    this.busy = this._sync().catch((e) => console.warn('push', e)).finally(() => {
      this.busy = null;
      if (this.again) {
        this.again = false;
        this.sync();
      }
    });
    return this.busy;
  }

  async _sync() {
    const chats = this.client.listChats();
    const off = await this.offSet();
    const sent = (await this.client.getLocal(SENT_KEY)) || {};
    const refused = (await this.client.getLocal(REFUSED_KEY)) || {};
    const forget = () => {
      for (const id of this.asked) delete refused[id];
      this.asked.clear();
    };
    forget();
    const now = Date.now();
    let wake = Infinity; // the earliest time a refused push may be sent again
    // `here` to every server first: the pushes below may be many, and one
    // server that is slow to answer them must not hold up the others
    const ready = new Map(); // server -> endpoint
    for (const server of new Set(chats.map((c) => c.server))) {
      const endpoint = await this._prepare(server);
      if (endpoint) ready.set(server, endpoint);
    }
    // each server on its own: one that is slow to answer holds up only its own
    await Promise.all([...ready].map(async ([server, endpoint]) => {
      for (const c of chats.filter((x) => x.server === server)) {
        const want = !off.has(c.id) && !c.left && !c.deleted;
        const have = sent[c.id] === endpoint;
        const fresh = now - (this.renewed.get(c.id) ?? -Infinity) < RENEW_MS;
        if (want === have && (!want || fresh)) continue;
        const r = refused[c.id];
        if (r?.endpoint === endpoint && r.want === want && (r.until === null || r.until > now)) {
          if (r.until !== null) wake = Math.min(wake, r.until);
          continue;
        }
        // a failure of the connection is not recorded, so the next sync tries again
        const res = await this.client.setPush(c.id, endpoint, want).catch((e) => { console.warn('push', e); return null; });
        // no answer in time: the rest of this server waits for the next sync,
        // not one such wait each
        if (res?.code === 'lost') break;
        if (res?.t === 'ok' || (!want && res?.code === 'notfound')) {
          if (want) {
            sent[c.id] = endpoint;
            this.renewed.set(c.id, Date.now());
          } else {
            delete sent[c.id];
            this.renewed.delete(c.id);
          }
          delete refused[c.id];
        } else if (res?.code === 'bad' || res?.code === 'limit') {
          // `limit` with `retry`: again after that time; `bad`, or `limit`
          // without `retry` (the box has every endpoint the server allows,
          // and the user was told): not again with this endpoint. The time
          // counts from the answer: the request may have waited long
          // at least a second, at most a day (a timer cannot hold more, and
          // fires at once); a `retry` that is no number counts as none
          const until = res.code === 'limit' && typeof res.retry === 'number' && res.retry >= 0
            ? Date.now() + Math.min(Math.max(res.retry, 1000), DAY_MS) : null;
          refused[c.id] = { endpoint, want, until };
          // refused for good: the server does not have it, whatever it said before
          if (want && until === null) delete sent[c.id];
          if (until !== null) wake = Math.min(wake, until);
        }
      }
    }));
    forget(); // asked for while this ran: the next sync sends them
    await this.client.setLocal(SENT_KEY, sent);
    await this.client.setLocal(REFUSED_KEY, refused);
    clearTimeout(this.wakeTimer);
    if (wake < Infinity) this.wakeTimer = setTimeout(() => this.sync(), Math.max(0, wake - Date.now()));
    // A subscription made now, or notifications just allowed, may be the
    // only thing an open connection was waiting for.
    this._hereAll();
  }

  /** A new connection: the subscription may need the server's key from `hi`. */
  async _onOpen(server) {
    if (this.permission() !== 'granted') return;
    // a sync that runs now may take long, and began without this connection
    if (this.busy && this.client.signedIn && this.client.listChats().some((c) => c.server === server)) await this._prepare(server);
    await this.sync();
    this._here(server);
  }

  _hereAll() {
    for (const server of this.conns.keys()) this._here(server);
  }

  /**
   * Sends `here` on the open connection to a server, at most once, if the
   * user can see new messages arrive and the device has a subscription for
   * the server's current key.
   */
  _here(server) {
    const c = this.conns.get(server);
    const sub = this.subs.get(server);
    if (!c || c.here || !sub || !this.visible || this.permission() !== 'granted') return;
    if (this.keys.get(server) !== this._vapid(server)) return; // a new key: sync replaces the subscription first
    c.here = true;
    // Best effort: without it the server only sends pushes this device
    // does not need. Never sent again: `here` is allowed once per connection.
    // (signed out meanwhile: it throws)
    Promise.resolve().then(() => this.client.here(server, sub.endpoint)).catch((e) => console.warn('push', e));
  }

  /** Removes every push subscription of this device (sign-out). */
  async unsubscribeAll() {
    if (!('serviceWorker' in navigator)) return;
    // best effort, one registration at a time: signing out must go on
    for (const reg of await navigator.serviceWorker.getRegistrations()) {
      const sub = await reg.pushManager?.getSubscription().catch(() => null);
      await sub?.unsubscribe().catch(() => {});
      if (new URL(reg.scope).pathname.includes('/push/')) await reg.unregister().catch(() => {});
    }
  }
}
