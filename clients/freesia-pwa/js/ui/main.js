// Entry point: checks the browser, loads the language, opens the local
// database and the client, registers the service worker and shows the
// first screen.

import { t, setLanguage, pickLanguage } from '../i18n.js';
import { h } from './dom.js';
import { pressFeedback, toast } from './feedback.js';
import { enterHidesKeyboard, escapeGoesBack, listArrows } from './keys.js';
import { onlyTab } from './onetab.js';
import { showUnsent } from './unsent.js';

const LANG_KEY = 'freesia-language'; // the language choice is not secret
// the local value (client.getLocal) of the automatic downloads setting: false turns them off
const AUTO_DOWNLOAD = 'autoDownload';

/** The running app, for tests and debugging from the console. */
export const running = {};

/** The features the client needs (plan 5.9). */
function missingFeatures() {
  const missing = [];
  if (typeof WebAssembly !== 'object') missing.push('WebAssembly');
  if (typeof WebSocket !== 'function') missing.push('WebSocket');
  if (!globalThis.indexedDB) missing.push('IndexedDB');
  if (!globalThis.crypto?.getRandomValues) missing.push('crypto.getRandomValues');
  if (!navigator.storage?.getDirectory) missing.push('OPFS');
  if (!('serviceWorker' in navigator)) missing.push('Service Worker');
  if (!navigator.locks) missing.push('Web Locks');
  if (!CSS.supports('color', 'light-dark(#000, #fff)')) missing.push('CSS light-dark()');
  return missing;
}

function fatal(root, title, detail, action) {
  root.replaceChildren(h('section', { class: 'screen vstack gap-4' },
    h('h1', null, title),
    detail ? h('p', { class: 'text-light' }, detail) : null,
    action));
}

/**
 * Updates wait for "Update" (plan 5.5). A new worker the browser made
 * active by itself, with every window closed, still serves the approved
 * version and says so ('state'); "Update" approves it.
 */
function updater(registration) {
  const ask = (worker, message) => new Promise((resolve) => {
    if (!worker) { resolve(null); return; }
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 5000);
    channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    worker.postMessage(message, [channel.port2]);
  });
  const u = {
    pending: false, // the active worker waits for "Update"
    async lookPending() {
      u.pending = !!(await ask(registration?.active, { type: 'state' }))?.pending;
      return u.pending;
    },
    // Resolves 'ready', 'latest' or 'failed'. A new version whose install
    // fails (a file of the shell could not be fetched) becomes redundant and
    // must not be reported as "the latest version".
    async check() {
      if (!registration) return 'latest';
      try {
        await registration.update();
      } catch {
        return 'failed';
      }
      const w = registration.installing;
      if (w) {
        await new Promise((resolve) => {
          const done = () => { if (w.state === 'installed' || w.state === 'redundant' || w.state === 'activated') resolve(); };
          w.addEventListener('statechange', done);
          done();
          setTimeout(resolve, 30000);
        });
        if (w.state === 'redundant') return 'failed';
      }
      return registration.waiting || (await u.lookPending()) ? 'ready' : 'latest';
    },
    async apply() {
      const w = registration?.waiting;
      if (w) {
        navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
        w.postMessage({ type: 'update' });
      } else if (u.pending && (await ask(registration?.active, { type: 'update' }))) {
        location.reload();
      }
    },
  };
  return u;
}

/**
 * The screen when the database is newer than this version: an older one
 * was put on the server after a newer one had upgraded the data here
 * (review 17). Only a newer version opens it, so the way out is "Update",
 * which the app's own screens would never show.
 */
function olderThanData(root, registration, updates) {
  const button = h('button', { type: 'button' }, t('Update'));
  button.onclick = async () => {
    button.disabled = true;
    try {
      // a newer version already here needs no network
      if (registration?.waiting || (await updates.lookPending())) {
        await updates.apply();
        return;
      }
      const found = await updates.check();
      if (found === 'ready') await updates.apply();
      else if (found === 'failed') toast(t('The update could not be installed. Try again later.'), 'warning');
      else toast(t('No newer version is offered yet. Try again later.'));
    } finally {
      button.disabled = false;
    }
  };
  fatal(root, t('This version of Freesia is older than the data on this device.'),
    t('Update the app to open your chats. Nothing has been lost.'), button);
}

async function main() {
  self.freesiaStarted = true; // js/rescue.js waits for it
  const root = document.getElementById('app');
  pressFeedback();
  listArrows();
  enterHidesKeyboard();
  // A file dropped anywhere outside an open chat would make the browser
  // open it in place of the app: such a drop does nothing.
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (e) => {
      if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault();
    });
  }
  await setLanguage(pickLanguage(localStorage.getItem(LANG_KEY)));
  const missing = missingFeatures();
  if (missing.length) {
    fatal(root, t('This browser is not supported.'), t('Missing: {list}. Use a current version of Chrome, Safari or Firefox.', { list: missing.join(', ') }));
    return;
  }

  await onlyTab((take) => fatal(root, t('Freesia is open in another tab.'), t('If you continue here, the other tab stops.'),
    h('button', { type: 'button', onclick: take }, t('Continue here'))));

  // The core loads libsodium with top-level await; importing it after the
  // check keeps an unsupported browser on the message above.
  const [{ Client }, { IDBStorage }, { OPFSFileStore }, { Push }, { App, describeError }, screens] = await Promise.all([
    import('../client.js'), import('../db.js'), import('../opfs.js'), import('../push.js'), import('./app.js'), loadScreens(),
  ]);
  if (!OPFSFileStore.supported()) {
    fatal(root, t('This browser is not supported.'), t('Missing: {list}. Use a current version of Chrome, Safari or Firefox.', { list: 'OPFS' }));
    return;
  }
  navigator.storage.persist?.().catch(() => {}); // a request the browser may refuse; nothing to do then

  const swURL = new URL('../../sw.js', import.meta.url).href;
  let registration = null;
  try {
    registration = await navigator.serviceWorker.register(swURL, { scope: new URL('../../', import.meta.url).href });
  } catch (e) {
    console.warn('service worker', e);
  }

  const updates = updater(registration);
  let storage;
  try {
    storage = await IDBStorage.open('freesia');
  } catch (e) {
    if (e?.name !== 'VersionError') throw e;
    olderThanData(root, registration, updates);
    return;
  }
  // a newer version in another tab upgraded the database: take that version too
  storage.onversionchange = () => location.reload();
  const fileStore = new OPFSFileStore();
  const client = await Client.open({ storage, fileStore });
  const app = new App(root, client);
  running.app = app;
  escapeGoesBack(app);
  app.fileStore = fileStore;
  app.push = Push.supported() ? new Push(client, swURL) : null;

  // Language: saved on this device; the service worker gets the
  // notification text in the chosen language.
  const sendStrings = () => {
    const strings = { title: 'Freesia', newMessage: t('New message') };
    navigator.serviceWorker.getRegistrations?.().then((regs) => {
      for (const r of regs) r.active?.postMessage({ type: 'strings', strings });
    }).catch(() => {}); // best effort: notifications are in English then
  };
  app.setLanguage = async (code) => {
    localStorage.setItem(LANG_KEY, code);
    await setLanguage(code);
    sendStrings();
    app.render();
  };
  sendStrings();

  app.updateReady = () => !!registration?.waiting || updates.pending;
  app.checkUpdate = updates.check;
  app.applyUpdate = updates.apply;
  updates.lookPending().then((p) => { if (p) app.toastUpdate?.(); }).catch(() => {});
  registration?.addEventListener('updatefound', () => {
    const w = registration.installing;
    w?.addEventListener('statechange', () => {
      if (w.state === 'installed' && navigator.serviceWorker.controller) {
        app.toastUpdate?.();
      }
    });
  });

  app.toastUpdate = () => toast(t('A new version is ready. Update it in Settings.'));

  for (const [name, render] of Object.entries(screens)) app.register(name, render);

  client.on('account', ({ state }) => {
    // every way out of the account, not only the Sign out button (texts
    // typed in its chats must not show in the next account's)
    if (state === 'signed-out') { app.drafts.clear(); app.answers.clear(); app.reset('start'); }
    // the account box was closed, deleted or refused (draft "Changing the Master Secret")
    else if (state !== 'changed' && client.accountState().stopped) app.reset('stopped');
  });
  // the chat list shows notices about the account
  const refreshNotices = () => { if (app.current?.name === 'chats') app.render(); };
  client.on('master-change', refreshNotices);
  client.on('warning', (w) => {
    if (['chat-deleted', 'upload-left', 'push-limit', 'server-refused', 'account-invite', 'master-leaked', 'storage-full', 'not-stored'].includes(w.code)) {
      toast(describeError(w), w.code === 'master-leaked' ? 'danger' : 'warning');
    }
    // the chat list shows these until they are dealt with
    if (w.code === 'account-invite' || w.code === 'master-leaked') refreshNotices();
  });
  const unsent = () => showUnsent(client).catch((e) => console.warn('unsent', e));
  client.on('warning', (w) => { if (w.code === 'chat-deleted') unsent(); });
  // a newer server, chat kind or the like (the client says it once per run)
  client.on('warning', (w) => { if (w.code === 'newer-version') toast(describeError(w), 'warning'); });
  // what was left to finish once the server could be reached, and failed
  // (a full quota or a disabled code: the work waits and is tried again)
  client.on('warning', (w) => { if (w.code === 'not-done') toast(describeError({ code: w.cause, message: w.message }), w.retried ? 'warning' : 'danger'); });
  client.on('error', (e) => {
    console.error('client', e);
    // a message that was not sent says so in its chat; a reaction is gone from it
    if (e.reaction) toast(t('Your reaction was not sent.'), 'danger');
  });

  // Automatic downloads (plan 5.8): on unless turned off in Settings, and
  // only while the app is on screen. The setting is kept on this device
  // and erased on sign-out, so it is on again after signing back in.
  const applyAutoDownload = async () => {
    const on = await app.autoDownload.on();
    client.setAutoDownload(on && document.visibilityState === 'visible');
  };
  app.autoDownload = {
    on: async () => (await client.getLocal(AUTO_DOWNLOAD)) !== false,
    set: async (on) => {
      await client.setLocal(AUTO_DOWNLOAD, !!on);
      await applyAutoDownload();
    },
  };
  document.addEventListener('visibilitychange', () => { applyAutoDownload().catch((e) => console.warn('auto download', e)); });
  client.on('account', ({ state }) => { if (state === 'signed-out') applyAutoDownload().catch((e) => console.warn('auto download', e)); });
  applyAutoDownload().catch((e) => console.warn('auto download', e));

  // A phone back online, or back on screen, does not wait for the next
  // attempt to connect, which may be a minute away.
  window.addEventListener('online', () => client.wake());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') client.wake(); });

  // The number of unread messages in the tab's title and on the installed
  // app's icon (where the browser has a badge), so that a tab in the
  // background or the app in the dock shows that something came.
  let unreadShown = -1;
  const showUnread = () => {
    let n = 0;
    try {
      if (client.signedIn) for (const c of client.listChats()) if (!c.left && !c.deleted) n += c.unread || 0;
    } catch {
      n = 0;
    }
    if (n === unreadShown) return;
    unreadShown = n;
    document.title = n ? `(${n}) Freesia` : 'Freesia';
    if (n) navigator.setAppBadge?.(n).catch(() => {});
    else navigator.clearAppBadge?.().catch(() => {});
  };
  client.on('chats-changed', showUnread);
  // After Back a browser (Chromium) shows the title the earlier screen had
  // when it was left, with the number of that moment. Only a title that
  // changes is taken over, so it changes twice; the mark has no width.
  window.addEventListener('popstate', () => {
    const now = document.title;
    document.title = `${now}\u200b`;
    document.title = now;
  });
  // a new message counts as unread without a change of the chat list; the
  // count waits a moment, so a message the open chat marks read at once
  // does not flash "(1)" in the title and the badge
  let later = 0;
  client.on('message', () => { clearTimeout(later); later = setTimeout(showUnread, 300); });
  client.on('account', showUnread);

  // Push starts once there is an account: now, or after sign-in.
  let pushStarted = false;
  const startPush = () => {
    if (pushStarted || !client.signedIn || !app.push) return;
    pushStarted = true;
    app.push.start();
  };
  client.on('chats-changed', startPush);
  client.on('account', ({ state }) => {
    if (state === 'signed-out' && pushStarted) {
      app.push.stop();
      pushStarted = false;
    }
  });

  const state = client.accountState();
  showUnread();
  unsent(); // closed before the user saw it
  if (state.stopped) {
    app.reset('stopped');
  } else if (client.signedIn) {
    startPush();
    if (state.masterChange?.phase === 'save') app.reset('newKey');
    // a new account whose key the user has not confirmed saving yet
    else if (await client.getLocal('keyUnsaved')) app.reset('saveKey', { keyText: client.accountKeyText() });
    else app.reset('chats');
  } else {
    app.reset('start');
  }
}

async function loadScreens() {
  const [account, chats, chat, contacts, groups, settings, master, archives] = await Promise.all([
    import('./account.js'), import('./chats.js'), import('./chat.js'), import('./contacts.js'), import('./groups.js'), import('./settings.js'),
    import('./master.js'), import('./archives.js'),
  ]);
  return {
    start: account.startScreen,
    saveKey: account.saveKeyScreen,
    chats: chats.chatsScreen,
    chat: chat.chatScreen,
    addContact: contacts.addContactScreen,
    shareKey: contacts.shareKeyScreen,
    contacts: contacts.contactsScreen,
    newGroup: groups.newGroupScreen,
    inviteMembers: groups.inviteMembersScreen,
    members: groups.membersScreen,
    recreate: groups.recreateScreen,
    settings: settings.settingsScreen,
    changeKey: master.changeKeyScreen,
    newKey: master.newKeyScreen,
    stopped: master.stoppedScreen,
    restore: master.restoreScreen,
    leak: master.leakScreen,
    archives: archives.archivesScreen,
    archive: archives.archiveScreen,
  };
}

main().catch((e) => {
  console.error(e);
  // with "Update": a newer version is the only way out of this one
  if (self.freesiaRescue) self.freesiaRescue(String(e && e.message || e));
  else fatal(document.getElementById('app'), 'Freesia could not start.', String(e && e.message || e));
});
