// The application shell: one screen at a time in <main>, a back stack
// kept in history.state (the address never changes, so nothing secret or
// identifying gets into it), and the client's events.
//
// A new screen slides in from the end side (Back: the other way round)
// with a view transition, where the browser has them and the user did not
// ask for less motion; elsewhere it replaces the old one at once, as does
// reset(). A screen can ask to be shown only once its content is there
// (ready(), at most READY_WAIT), and to run code once it is on the page
// (shown()). Back puts the screen it returns to at the scroll position it
// was left at.

import { h, clear, icon, later, iconButton, isolate } from './dom.js';
import { t } from '../i18n.js';
import { toast } from './feedback.js';
import { prefersLessMotion } from './motion.js';

// The longest a screen waits for its ready() promises before it is shown anyway (ms).
const READY_WAIT = 400;
// The longest a view transition waits for the shown() work of a screen (ms).
const SHOWN_WAIT = 100;

const sameParams = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

export class App {
  constructor(root, client) {
    this.root = root;
    this.client = client;
    this.stack = [];
    this.current = null;
    this.screens = new Map();
    this.cleanup = [];
    this.ignorePops = 0;
    // the number of the newest screen asked for: an older one still being
    // prepared is dropped (a second tap that came first, a fast Back)
    this.token = 0;
    this.pending = false;
    this.readies = [];
    this.shownFns = [];
    /** Resolves when the screen on the page has finished coming in. */
    this.settled = Promise.resolve();
    this.uaTransition = false;
    // Text typed in a chat and not sent, by chat id, in memory only: the
    // system Back key or a swipe back leaves a chat without asking (a
    // popstate cannot be refused), and the text is there when it opens again.
    this.drafts = new Map();
    this.answers = new Map(); // the message such a text answers, by chat id
    // The app puts each screen at its scroll position itself. Left to the
    // browser, Back set the page's scroll to the list's before the slide
    // began, and the chat jumped to its top on the way out.
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    window.addEventListener('popstate', (e) => {
      if (this.ignorePops > 0) {
        this.ignorePops--;
        return;
      }
      // the browser animated the way back itself (a swipe in Safari): no slide of our own
      this.uaTransition = !!e.hasUAVisualTransition;
      this.back(true);
      this.uaTransition = false;
    });
  }

  register(name, render) {
    this.screens.set(name, render);
  }

  /**
   * Shows a screen; `replace` drops the current one from the stack. An
   * action that waits for something first keeps `current` as it was and
   * goes on only if it still is the same: the user may have gone Back or
   * opened a chat meanwhile, and a late screen would take its place, with
   * the text typed there.
   */
  go(name, params = {}, { replace = false } = {}) {
    // the same tap twice while its screen is being prepared
    if (this.pending && this.current?.name === name && sameParams(this.current.params, params)) return;
    if (this.current && !replace) {
      this.current.scroll = window.scrollY;
      this.stack.push(this.current);
      history.pushState({ depth: this.stack.length }, '');
    }
    this.current = { name, params };
    this.show('forward', 0);
  }

  /** Clears the stack and shows a screen. */
  reset(name, params = {}) {
    const depth = this.stack.length;
    this.stack = [];
    this.current = { name, params };
    if (depth) {
      this.ignorePops++;
      history.go(-depth);
    }
    this.show(null, 0);
  }

  back(fromPopstate = false) {
    if (!this.stack.length) return;
    this.current = this.stack.pop();
    if (!fromPopstate) {
      this.ignorePops++;
      history.back();
    }
    this.show(this.uaTransition ? null : 'back', this.current.scroll ?? 0);
  }

  /** For a screen with nothing to show: shows the screen `name` instead. Returns null. */
  leave(name) {
    queueMicrotask(() => this.reset(name));
    return null;
  }

  /** Re-renders the current screen (after a change), where it was scrolled to. */
  render() {
    this.show(null, window.scrollY);
  }

  /**
   * While a screen renders: show it only once `promise` settles (at most
   * READY_WAIT), so that it does not come in empty and fill up after.
   */
  ready(promise) {
    this.readies.push(Promise.resolve(promise).catch(() => {}));
  }

  /**
   * While a screen renders: run `fn` once the screen is on the page, before
   * it is drawn. A promise it returns holds a view transition's new picture
   * back for at most SHOWN_WAIT.
   */
  shown(fn) {
    this.shownFns.push(fn);
  }

  /** Renders the current screen and puts it on the page; `dir` forward, back or null (no slide). */
  show(dir, scroll) {
    const token = ++this.token;
    this.pending = true;
    for (const fn of this.cleanup.splice(0)) fn();
    this.readies = [];
    this.shownFns = [];
    const render = this.screens.get(this.current.name);
    const el = render(this, this.current.params);
    // the screen navigated somewhere else while rendering
    if (token !== this.token) return;
    const readies = this.readies.splice(0);
    const shownFns = this.shownFns.splice(0);

    const swap = () => {
      if (token !== this.token) return undefined;
      this.pending = false;
      clear(this.root);
      if (el) this.root.append(el);
      window.scrollTo(0, scroll);
      const waits = shownFns.map((fn) => fn()).filter((r) => r && typeof r.then === 'function');
      return waits.length ? Promise.race([Promise.all(waits), later(SHOWN_WAIT)]) : undefined;
    };
    const put = () => {
      if (token !== this.token) return;
      const slide = dir && el && typeof document.startViewTransition === 'function'
        && !prefersLessMotion() && document.visibilityState === 'visible';
      if (!slide) {
        delete document.documentElement.dataset.nav;
        this.settled = Promise.resolve();
        swap();
        return;
      }
      const html = document.documentElement;
      html.dataset.nav = dir;
      const vt = document.startViewTransition(() => swap());
      // a transition the browser skips (the page was hidden, a newer one
      // started) still changes the page: nothing to report
      vt.ready.catch(() => {});
      this.settled = vt.finished.catch(() => {});
      this.settled.then(() => { if (token === this.token) delete html.dataset.nav; });
    };
    if (!readies.length) put();
    else Promise.race([Promise.all(readies), later(READY_WAIT)]).then(put);
  }

  /** Registers a function that runs when the screen changes. */
  onLeave(fn) {
    this.cleanup.push(fn);
  }

  /** Subscribes to a client event until the screen changes. */
  listen(event, fn) {
    this.onLeave(this.client.on(event, fn));
  }

  /** Listens to a DOM event (on document, window...) until the screen changes. */
  on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this.onLeave(() => target.removeEventListener(type, fn, opts));
  }

  /** A header bar: back button, title, actions. */
  header(title, { back = true, actions = [], status = null } = {}) {
    return h('header', { class: 'bar' },
      back && this.stack.length
        ? iconButton(t('Back'), icon('arrow-left', { flip: true }), { class: 'icon ghost back', onclick: () => this.back() })
        : null,
      h('h1', { dir: 'auto' }, title),
      h('div', { class: 'hstack gap-1' }, actions),
      status);
  }

  /** Runs an action and shows its error, if any, in plain words. */
  async run(fn) {
    try {
      return await fn();
    } catch (e) {
      toast(describeError(e), e?.code === 'queued' ? 'warning' : 'danger');
      if (e?.code !== 'queued') console.error(e);
      return undefined;
    }
  }
}

/** Plain words for the errors and the warnings (`code`) of the client core (plan 5.4). */
export function describeError(e) {
  // a write to OPFS or IndexedDB that did not fit
  if (e?.name === 'QuotaExceededError') return t('This device is out of space.');
  const code = e && e.code;
  switch (code) {
    case 'invite': return t('The invite code was not accepted.');
    case 'limit': return t('The server is out of space.');
    case 'refused':
    case 'server-refused': return t('The server did not accept the address, the code or the key.');
    case 'invalid': return t('This is not a valid key.');
    case 'next-gone': return t('The new account box no longer exists on the server. Cancel the change and start again.');
    case 'conflict': return t('Someone changed this at the same time. Try again.');
    case 'denied': return t('The server did not accept the key.');
    case 'notfound': return t('This chat no longer exists on the server.');
    case 'toolarge': return t('This is too large.');
    case 'textlong': return t('The message is too long: at most 32768 characters.');
    case 'copylong': return t('This message is too long to be answered.');
    case 'noanswer': return t('This message can no longer be answered.');
    case 'fragment': return t('The message does not contain this part.');
    case 'notemoji': return t('A reaction is one emoji.');
    case 'blobfull': return t('The account\'s list of chats is full: it cannot take more chats.');
    case 'format': return t('This is not a chat history exported from Freesia.');
    case 'version': return t('This history was exported by a newer version of Freesia. Update the app to open it.');
    case 'lost':
    case 'unreachable': return t('No connection to the server. Try again later.');
    case 'queued': return t('No connection to the server. This is done as soon as it can be reached.');
    case 'busy': return t('Changing your account key is not finished.');
    case 'moved': return t('This key was replaced by a new one.');
    case 'newer-version': return t('This needs a newer version of Freesia. Check for an update in Settings.');
    case 'refused-key': return t('This key does not match the chat you already have.');
    case 'chat-deleted': return t('A chat was deleted on the server. Its history stays on this device, in Archives.');
    case 'upload-left': return t('The file "{name}" was not sent: you left the chat.', { name: isolate(e.name) });
    case 'push-limit': return t('This chat cannot notify this device: too many devices are subscribed to it.');
    case 'account-invite': return t('The server no longer accepts changes to your account: its invite code was disabled.');
    case 'storage-full': return t('This device is out of space. Files that do not fit are not downloaded automatically.');
    case 'not-stored': return t('New messages cannot be saved on this device. Free some space: they will load again.');
    case 'master-leaked': return t('Someone else has your account key: a record that only the key can write was found. Change your account key.');
    default: return t('Something went wrong: {message}', { message: (e && e.message) || String(e) });
  }
}
