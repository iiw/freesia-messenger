// Service worker (plan 5.5 and 5.6): caches the whole app shell so the
// client works offline, runs a new version of the app only after the user
// taps "Update", and shows a generic notification for every push.
//
// A browser activates a waiting worker by itself once every window of the
// app is closed (a phone closes them often). So the version the user
// approved is kept apart (APPROVED), and a worker that became active
// without "Update" goes on serving that version's shell; the app asks it
// ('state') and offers "Update", which approves the new one. Only the
// worker itself (its push handler) runs before the approval.
//
// The same file is registered once more per message server under
// push/<hash>/, only to hold that server's push subscription.

'use strict';

// Bump VERSION with every change to the client: a changed sw.js is what
// tells the browser that there is an update.
const VERSION = '150';
const CACHE = `freesia-${VERSION}`;
const STRINGS = 'freesia-strings';
// Holds the number of the version the user approved, under 'version'.
const APPROVED = 'freesia-approved';
// The app's own registration; the others hold push subscriptions only.
// Caches are shared by every registration of the origin, so only the
// app's worker fills and clears them: a push worker, which takes over at
// once, would otherwise delete the shell the app still runs from while
// its new version waits for "Update".
const ROOT = new URL('./', self.location.href).href;
const isApp = () => self.registration.scope === ROOT;

// Every file of the app shell. test/shell.test.js checks that this list
// matches the files in the folder.
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'icons/apple-touch-icon.png',
  'icons/favicon-32.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-192.png',
  'icons/maskable-512.png',
  'icons/mark.svg',
  'js/account.js',
  'js/answers.js',
  'js/archives.js',
  'js/zip.js',
  'js/autodownload.js',
  'js/avatar.js',
  'js/blob.js',
  'js/box.js',
  'js/chats.js',
  'js/client.js',
  'js/crypto.js',
  'js/db.js',
  'js/emoji.js',
  'js/files.js',
  'js/groups.js',
  'js/i18n.js',
  'js/invitations.js',
  'js/json.js',
  'js/keys.js',
  'js/master.js',
  'js/messages.js',
  'js/nomodule.js',
  'js/rescue.js',
  'js/opfs-worker.js',
  'js/opfs.js',
  'js/push.js',
  'js/qr/decode.js',
  'js/qr/encode.js',
  'js/ui/account.js',
  'js/ui/answers.js',
  'js/ui/app.js',
  'js/ui/archives.js',
  'js/ui/chat.js',
  'js/ui/chatmenu.js',
  'js/ui/chats.js',
  'js/ui/composer.js',
  'js/ui/contacts.js',
  'js/ui/dialogs.js',
  'js/ui/dom.js',
  'js/ui/emoji.js',
  'js/ui/feed.js',
  'js/ui/feedback.js',
  'js/ui/groups.js',
  'js/ui/keys.js',
  'js/ui/main.js',
  'js/ui/master.js',
  'js/ui/media.js',
  'js/ui/message.js',
  'js/ui/messagemenu.js',
  'js/ui/motion.js',
  'js/ui/onetab.js',
  'js/ui/pictures.js',
  'js/ui/push.js',
  'js/ui/qr.js',
  'js/ui/search.js',
  'js/ui/settings.js',
  'js/ui/status.js',
  'js/ui/unsent.js',
  'js/ui/viewport.js',
  'js/wire.js',
  'locales/ar.json',
  'locales/bn.json',
  'locales/de.json',
  'locales/en.json',
  'locales/es.json',
  'locales/fr.json',
  'locales/hi.json',
  'locales/id.json',
  'locales/ja.json',
  'locales/ko.json',
  'locales/mr.json',
  'locales/pt.json',
  'locales/ru.json',
  'locales/ta.json',
  'locales/te.json',
  'locales/tr.json',
  'locales/ur.json',
  'locales/vi.json',
  'locales/zh.json',
  'vendor/libsodium/libsodium-wrappers.mjs',
  'vendor/libsodium/libsodium.mjs',
  'vendor/oat/css/00-base.css',
  'vendor/oat/css/01-theme.css',
  'vendor/oat/css/accordion.css',
  'vendor/oat/css/alert.css',
  'vendor/oat/css/animations.css',
  'vendor/oat/css/avatar.css',
  'vendor/oat/css/badge.css',
  'vendor/oat/css/button.css',
  'vendor/oat/css/card.css',
  'vendor/oat/css/dialog.css',
  'vendor/oat/css/dropdown.css',
  'vendor/oat/css/form.css',
  'vendor/oat/css/grid.css',
  'vendor/oat/css/progress.css',
  'vendor/oat/css/sidebar.css',
  'vendor/oat/css/skeleton.css',
  'vendor/oat/css/spinner.css',
  'vendor/oat/css/table.css',
  'vendor/oat/css/tabs.css',
  'vendor/oat/css/taginput.css',
  'vendor/oat/css/toast.css',
  'vendor/oat/css/tooltip.css',
  'vendor/oat/css/upload.css',
  'vendor/oat/css/utilities.css',
  'vendor/oat/img/check.svg',
  'vendor/oat/img/chevron.svg',
  'vendor/oat/img/radio-dot.svg',
  'vendor/oat/img/select-arrow.svg',
  'vendor/phosphor/icons.svg',
  'vendor/oat/js/base.js',
  'vendor/oat/js/dropdown.js',
  'vendor/oat/js/index.js',
  'vendor/oat/js/sidebar.js',
  'vendor/oat/js/tabs.js',
  'vendor/oat/js/taginput.js',
  'vendor/oat/js/toast.js',
  'vendor/oat/js/tooltip.js',
  'vendor/oat/js/upload.js',
  'vendor/oat/oat.css',
  'vendor/unicode-emoji/emoji.js',
];

self.addEventListener('install', (event) => {
  // No skipWaiting here: the new version waits for "Update" (plan 5.5).
  if (!isApp()) return;
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((p) => new Request(p, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  if (!isApp()) return;
  event.waitUntil((async () => {
    let approved = await approvedVersion();
    // the first version, or the one an earlier worker never recorded
    // (before 130), or one whose shell is gone: this one is approved
    if (!approved || !(await caches.has(`freesia-${approved}`))) approved = await approve();
    const keep = new Set([CACHE, STRINGS, APPROVED, `freesia-${approved}`]);
    for (const name of await caches.keys()) {
      if (name.startsWith('freesia-') && !keep.has(name)) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

let serving = null; // the cache the shell comes from, once known

async function approvedVersion() {
  const r = await (await caches.open(APPROVED)).match('version');
  return r ? r.text() : null;
}

/**
 * Records this version as approved and drops the shells of others. A
 * waiting worker leaves that to its activate: the active one still serves
 * its own shell until then, offline too.
 */
async function approve() {
  await (await caches.open(APPROVED)).put('version', new Response(VERSION));
  serving = CACHE;
  if (self.registration.waiting || self.registration.installing) return VERSION;
  for (const name of await caches.keys()) {
    if (name.startsWith('freesia-') && ![CACHE, STRINGS, APPROVED].includes(name)) await caches.delete(name);
  }
  return VERSION;
}

/** The cache of the approved version while it is there, else this one's. */
async function servingCache() {
  if (serving) return serving;
  const approved = await approvedVersion();
  const name = approved && (await caches.has(`freesia-${approved}`)) ? `freesia-${approved}` : CACHE;
  serving = name;
  return name;
}

self.addEventListener('message', (event) => {
  const d = event.data || {};
  if (d.type === 'update') {
    // "Update": a waiting worker is approved, then takes over (the page
    // reloads on controllerchange); an active one that is not approved
    // yet is approved and answers, and the page reloads
    if (!isApp()) return;
    // skipWaiting does nothing for a worker that is active already
    event.waitUntil(approve().then(() => self.skipWaiting()).then(() => {
      event.ports?.[0]?.postMessage({ approved: VERSION });
    }));
  } else if (d.type === 'state') {
    if (!isApp()) return;
    event.waitUntil(servingCache().then((name) => {
      event.ports?.[0]?.postMessage({ version: VERSION, pending: name !== CACHE });
    }));
  } else if (d.type === 'strings') {
    event.waitUntil(caches.open(STRINGS).then((c) => c.put('strings', new Response(JSON.stringify(d.strings)))));
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(await servingCache());
    if (req.mode === 'navigate') {
      const page = await cache.match('index.html');
      if (page) return page;
    }
    const hit = await cache.match(req, { ignoreSearch: true });
    return hit || fetch(req);
  })());
});

async function strings() {
  try {
    const r = await (await caches.open(STRINGS)).match('strings');
    if (r) return await r.json();
  } catch {
    // English then.
  }
  return {};
}

self.addEventListener('push', (event) => {
  // The push carries nothing; the notification says only that there is
  // something new. The earlier notification is replaced (draft "Push
  // Notifications"): closed first, so that the new one alerts again. A
  // notification shown in place of one with the same tag stays silent in
  // some browsers even with renotify.
  event.waitUntil((async () => {
    const s = await strings();
    for (const n of await self.registration.getNotifications()) n.close();
    await self.registration.showNotification(s.title || 'Freesia', {
      body: s.newMessage || 'New message',
      tag: 'freesia',
      renotify: true,
      icon: new URL('icons/icon-192.png', self.location.href).href,
    });
  })());
});

// The browser renewed or dropped this scope's push subscription (plan
// 5.6). Without a new one the worker subscribes again with the same
// server key; an open app is told, so it sends the new endpoint to the
// server at once. With no app open, the next start does it.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const key = event.oldSubscription?.options?.applicationServerKey;
    if (!event.newSubscription && key) {
      try {
        await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      } catch {
        // the app subscribes again when it starts
      }
    }
    for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      c.postMessage({ t: 'push-renewed' });
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      if (c.url.startsWith(ROOT) && 'focus' in c) return c.focus();
    }
    return self.clients.openWindow(ROOT);
  })());
});
