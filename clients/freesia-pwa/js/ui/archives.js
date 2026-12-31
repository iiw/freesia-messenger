// Archives (plan 3.8, plan 5.4 screens 3 and 7): exporting a chat's history
// to a file, importing one as a read-only archive, the list of archives,
// one archive read on its own, and attaching an archive to a chat, which
// then shows it above its first message (feed.js). Nothing here reaches a
// server.

import { h, clear, userText, icon, chatTitle, isolate, iconButton, download } from './dom.js';
import { t, tn, formatDay, formatSize } from '../i18n.js';
import { confirmDialog, modal } from './dialogs.js';
import { toast, busy } from './feedback.js';
import { arrange, messageItem, planFeed } from './message.js';
import { menuSheet } from './chatmenu.js';
import { showItem } from './feed.js';

const PAGE = 50;

/**
 * Exports a chat's history to a file, after a warning that the file is
 * plaintext. When this device has files of the chat, the user may take
 * them too: the file is then a ZIP.
 */
export async function exportHistory(app, chat) {
  const size = await app.run(() => app.client.exportSize(chat.id));
  if (!size) return;
  const withFiles = h('input', { type: 'checkbox' });
  const choice = await modal((close) => h('form', { method: 'dialog', class: 'vstack gap-4', onsubmit: (e) => { e.preventDefault(); close({ files: withFiles.checked }); } },
    h('h3', null, t('Export history?')),
    size.files
      ? [h('p', null, t('The messages of this chat are saved to a file on this device.')),
        h('label', { class: 'hstack gap-2' }, withFiles, h('span', null, t('Include the files downloaded to this device ({size})', { size: formatSize(size.bytes) })))]
      : h('p', null, t('The messages of this chat are saved to a file on this device, without the files themselves.')),
    h('p', null, t('The file is not encrypted: whoever gets it can read the chat. Keep it as safe as the chat itself.')),
    h('footer', { class: 'hstack gap-2 justify-end' },
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close(undefined) }, t('Cancel')),
      h('button', { type: 'submit' }, t('Export')))));
  if (!choice) return;
  const out = await app.run(() => app.client.exportChat(chat.id, { files: choice.files }));
  if (out) download(out.blob, out.name, choice.files ? 'application/zip' : 'application/json');
}

/** Asks for an export file and imports it as an archive; resolves with its info, or undefined. */
export function importHistory(app) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: '.json,.zip,application/json,application/zip', hidden: true });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return resolve(undefined);
      // a JSON or a ZIP with the files; the core checks the size before reading
      const a = await app.run(() => app.client.importHistory(file));
      if (a) toast(t('The history was imported as an archive.'));
      resolve(a);
    });
    // a picker closed without a file sends no event: nothing waits on it but this promise
    input.addEventListener('cancel', () => { input.remove(); resolve(undefined); });
    document.body.append(input);
    input.click();
  });
}

/** One line about an archive: how many messages, when it was exported. */
function archiveFacts(a) {
  const parts = [tn('{n} messages', a.count)];
  if (a.exported) parts.push(t('exported {date}', { date: formatDay(a.exported) }));
  return parts.join(' · ');
}

/** The chat an archive is attached to, by its title, or ''. */
function attachedTitle(app, a) {
  if (!a.attachedTo) return '';
  try { return chatTitle(app.client.getChat(a.attachedTo)); } catch { return ''; }
}

/** A dialog that lists the archives; resolves with the id chosen, or undefined. */
export async function pickArchive(app) {
  const list = await app.run(() => app.client.listArchives());
  if (!list) return undefined;
  return modal((close) => h('div', { class: 'vstack gap-4' },
    h('h3', null, t('Attach an archive')),
    list.length
      ? [h('p', { class: 'text-light' }, t('The archive is shown above the first message of this chat, on this device only.')),
        h('div', { class: 'menu-rows' }, list.map((a) => h('button', { type: 'button', class: 'ghost archive-pick', onclick: () => close(a.id) },
          userText('strong', a.title || t('Archive')),
          h('span', { class: 'text-light' }, archiveFacts(a)))))]
      : h('p', { class: 'text-light' }, t('There are no archives on this device. Import a history in Settings first.')),
    h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Close'))));
}

/** A dialog that lists the chats; resolves with the id chosen, or undefined. */
function pickChat(app) {
  const chats = app.client.listChats().filter((c) => !c.left && !c.pending && !c.deleted);
  return modal((close) => h('div', { class: 'vstack gap-4' },
    h('h3', null, t('Attach to a chat')),
    chats.length
      ? h('div', { class: 'menu-rows' }, chats.map((c) => h('button', { type: 'button', class: 'ghost', dir: 'auto', onclick: () => close(c.id) }, chatTitle(c))))
      : h('p', { class: 'text-light' }, t('No chats yet. Add a contact to start.')),
    h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Close'))));
}

/** The list of archives on this device, with Import on top. */
export function archivesScreen(app) {
  const client = app.client;
  const here = app.current; // a large import takes a while; see App.go
  const list = h('ul', { class: 'chat-list' });
  const render = async () => {
    const archives = await app.run(() => client.listArchives());
    if (!archives) return;
    clear(list);
    if (!archives.length) {
      list.append(h('li', { class: 'empty' }, h('p', { class: 'text-light' }, t('No archives yet.'))));
      return;
    }
    for (const a of archives) {
      const on = attachedTitle(app, a);
      list.append(h('li', null, h('button', { type: 'button', class: 'chat-item', onclick: () => app.go('archive', { id: a.id }) },
        h('span', { class: 'chat-main' },
          h('span', { class: 'chat-top' }, userText('strong', a.title || t('Archive'), { class: 'chat-title' }),
            a.deleted ? h('span', { class: 'badge', 'data-variant': 'danger' }, t('deleted')) : null),
          h('span', { class: 'chat-bottom' },
            h('span', { class: 'chat-preview text-light' }, on ? `${archiveFacts(a)} · ${t('shown in {title}', { title: isolate(on) })}` : archiveFacts(a)))))));
    }
  };
  const importBtn = h('button', { type: 'button', onclick: () => busy(importBtn, async () => {
    const a = await importHistory(app);
    if (a && app.current === here) app.go('archive', { id: a.id });
  }) }, t('Import history'));
  app.listen('archives-changed', render);
  app.ready(render());
  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('Archives')),
    h('p', { class: 'text-light' }, t('Chat histories imported on this device, and those of chats deleted on the server. They are read only, stay on this device and are never sent to a server.')),
    h('div', null, importBtn),
    list);
}

/** One archive, read only: its messages, its menu (attach, detach, delete). */
export function archiveScreen(app, { id }) {
  const client = app.client;
  let info = null;
  const here = app.current;
  // its archive is gone: back, unless the user went there already
  const gone = () => { if (app.current === here) app.back(); };
  const titleEl = h('span', { dir: 'auto' }, '');
  const header = app.header(titleEl, { actions: [
    iconButton(t('Archive menu'), icon('dots-three'), { class: 'icon ghost', onclick: () => info && archiveMenu(app, info) }),
  ] });
  const list = h('ol', { class: 'feed' });
  const scroller = h('div', { class: 'chat-scroll' });
  const urls = [];
  app.onLeave(() => urls.forEach((u) => URL.revokeObjectURL(u)));
  const feed = { app, chatId: null, group: false, onTransfer() {},
    blobURL: (bytes, type) => { const u = URL.createObjectURL(new Blob([bytes], { type })); urls.push(u); return u; } };
  // the message an answer refers to: read down to it if it is further up
  const shown = new Map(); // n -> element
  // The message moved to, {el, top}: it stays `top` below the top of the
  // window while pictures take their shape, until the user moves the feed.
  // `y` and `height` are the feed's scroll position and height with it there.
  let held = null;
  const hold = (el, top = el.getBoundingClientRect().top) => {
    scroller.scrollTop += el.getBoundingClientRect().top - top;
    held = { el, top, y: scroller.scrollTop, height: scroller.scrollHeight };
  };
  feed.goTo = async ({ n }) => {
    while (!shown.has(n) && more && before > n) {
      const at = before;
      await older(at - n + PAGE);
      if (before === at) return; // it could not be read
    }
    const el = shown.get(n);
    if (!el || app.current !== here) return;
    showItem(el, list);
    hold(el);
  };
  let before;
  let more = true;
  const olderBtn = h('button', { type: 'button', 'data-variant': 'secondary', class: 'older', hidden: true }, t('Earlier messages'));
  const note = h('p', { class: 'note' });
  const page = async (limit = PAGE) => {
    const msgs = await app.run(() => client.archiveMessages(id, { before, limit }));
    if (!msgs) return null;
    if (msgs.length) before = msgs[0].n;
    more = msgs.length === limit && before > 0;
    olderBtn.hidden = !more;
    const frag = document.createDocumentFragment();
    for (const { m } of planFeed(msgs)) {
      const { el } = messageItem(feed, m);
      if (!el) continue;
      shown.set(m.n, el);
      frag.append(el);
    }
    return frag;
  };
  // one page at a time, in order
  let reading = Promise.resolve();
  const older = (limit) => (reading = reading.then(async () => {
    const frag = await page(limit);
    if (!frag) return;
    const fromEnd = scroller.scrollHeight - scroller.scrollTop;
    list.prepend(frag);
    arrange(list);
    scroller.scrollTop = scroller.scrollHeight - fromEnd;
  }).catch((e) => console.error('archive', e)));
  olderBtn.addEventListener('click', () => busy(olderBtn, () => older()));
  const load = async () => {
    const all = await app.run(() => client.listArchives());
    info = all?.find((a) => a.id === id) || null;
    if (!info) { gone(); return; }
    titleEl.textContent = info.title || t('Archive');
    note.textContent = `${t('Archive, read only.')} ${archiveFacts(info)}`;
    before = undefined;
    shown.clear();
    clear(list);
    const frag = await page();
    if (frag) list.append(frag);
    arrange(list);
  };
  app.listen('archives-changed', async () => {
    const all = await app.run(() => client.listArchives());
    if (!all?.some((a) => a.id === id)) gone();
    else info = all.find((a) => a.id === id);
  });
  app.ready(load());
  const wrap = h('div', { class: 'feed-wrap' }, olderBtn, note, list);
  // It opens at its end and stays there while its last messages and the
  // screen take their final size, until the user scrolls away from it.
  let atEnd = true;
  const toEnd = () => { if (atEnd) scroller.scrollTop = scroller.scrollHeight; };
  scroller.addEventListener('scroll', () => { atEnd = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 40; }, { passive: true });
  scroller.addEventListener('scroll', () => {
    if (!held || scroller.scrollTop === held.y) return;
    // the feed grew: the browser moved it for that, not the user
    if (held.el.isConnected && scroller.scrollHeight !== held.height) hold(held.el, held.top);
    else held = null;
  }, { passive: true });
  const grows = new ResizeObserver(() => {
    if (held?.el.isConnected) hold(held.el, held.top);
    else toEnd();
  });
  grows.observe(wrap);
  grows.observe(scroller);
  app.onLeave(() => grows.disconnect());
  app.shown(toEnd);
  scroller.append(wrap);
  const screen = h('section', { class: 'screen chat archive' }, header, scroller);
  screen.style.setProperty('--composer-h', '0px');
  const sizes = new ResizeObserver(() => screen.style.setProperty('--bar-h', `${header.offsetHeight}px`));
  sizes.observe(header);
  app.onLeave(() => sizes.disconnect());
  return screen;
}

function archiveMenu(app, a) {
  const client = app.client;
  const items = [];
  const add = (label, fn, variant) => items.push({ label, fn, variant });
  add(t('Attach to a chat'), async () => {
    const chatId = await pickChat(app);
    if (!chatId) return;
    if (await app.run(async () => { await client.attachArchive(chatId, a.id); return true; })) {
      toast(t('The archive is shown above the first message of the chat.'));
    }
  });
  if (a.attachedTo) add(t('Detach from the chat'), () => app.run(() => client.detachArchive(a.attachedTo)));
  add(t('Delete archive'), async () => {
    if (!await confirmDialog({ title: t('Delete archive?'), text: t('The archive is deleted from this device. This cannot be undone.'), yes: t('Delete'), danger: true })) return;
    // the archive screen goes back by itself once its archive is gone
    await app.run(() => client.deleteArchive(a.id));
  }, 'danger');
  return menuSheet(a.title || t('Archive'), items);
}
