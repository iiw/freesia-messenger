// Contacts: the list of the user's direct chats, hidden ones included, and
// adding a contact (plan 5.4, screen 5): make a new chat and hand its key
// over in person (QR code) or as text, or take the other person's key by
// scanning or pasting it.

import { h, clear, copyText, isolate, userText, chatTitle, icon, stateBadge } from './dom.js';
import { t, language } from '../i18n.js';
import { scanQR, showQR } from './qr.js';
import { contactMenu } from './chatmenu.js';
import { confirmDialog } from './dialogs.js';
import { busy, doneIn, newChat, toast } from './feedback.js';
import { fadeIn } from './motion.js';
import { avatar } from './pictures.js';
import { searchInput, onSearch } from './search.js';
import { MAX_TITLE } from '../client.js';

// How long after the last key the list is filtered (ms).
const FILTER_WAIT = 150;

/**
 * Every direct chat by name, hidden and deleted ones too (marked), with
 * "Add contact" on top. A chat replaced by a new one is left out: the new
 * one stands for the contact. A tap opens the chat; a hidden one opens
 * read only, and comes back when its key is added again; a deleted one
 * whose history became an archive opens the archive. Each row has a
 * menu to rename, hide or delete the contact without opening the chat.
 */
export function contactsScreen(app) {
  const client = app.client;
  const list = h('ul', { class: 'chat-list contact-list' });
  const search = searchInput(app, t('Search contacts'));
  const collator = new Intl.Collator(language(), { sensitivity: 'base', numeric: true });

  // a tap opens the chat; the "⋯" next to it renames, hides or deletes
  const row = (c) => h('li', { class: 'contact-row' }, h('button', {
    type: 'button', class: c.left ? 'chat-item muted' : 'chat-item', 'data-id': c.id,
    // the row stays pressed while the chat is prepared (app.ready)
    onclick: (e) => {
      e.currentTarget.classList.add('opening');
      if (c.archived && c.archive) app.go('archive', { id: c.archive });
      else app.go('chat', { chatId: c.id });
    },
    // a right click (a long press on Android): the same menu as "⋯"
    oncontextmenu: (e) => { e.preventDefault(); contactMenu(app, c); },
  }, avatar(app.client, c), h('span', { class: 'chat-main' },
    h('span', { class: 'chat-top' }, userText('strong', chatTitle(c), { class: 'chat-title' }), stateBadge(c)))),
  h('button', {
    type: 'button', class: 'icon ghost', 'aria-label': t('Contact menu'), title: t('Contact menu'),
    onclick: () => contactMenu(app, c),
  }, icon('dots-three')));

  const render = () => {
    const all = client.listChats()
      .filter((c) => c.kind === 'direct' && !c.pending && !c.replaced && !c.closed)
      .map((c) => ({ c, name: chatTitle(c) }))
      .sort((a, b) => collator.compare(a.name, b.name) || (a.c.id < b.c.id ? -1 : 1));
    const q = search.value.trim().toLocaleLowerCase();
    const shown = q ? all.filter((x) => x.name.toLocaleLowerCase().includes(q)) : all;
    // a re-render keeps the focus on the same contact
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    clear(list);
    search.hidden = all.length === 0;
    if (!shown.length) {
      list.append(h('li', { class: 'empty' }, h('p', { class: 'text-light' }, q ? t('Nothing found.') : t('No contacts yet.'))));
      return;
    }
    list.append(...shown.map((x) => row(x.c)));
    if (focused) list.querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  };

  onSearch(app, search, () => { render(); fadeIn(list); }, FILTER_WAIT);
  app.listen('chats-changed', render);
  render();

  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('Contacts')),
    h('div', { class: 'hstack gap-2 wrap' },
      h('button', { type: 'button', onclick: () => app.go('addContact') }, t('Add contact'))),
    search,
    list);
}

const CHAT_QR_WARNING = () => t('Whoever sees this code can read the chat. Show it only in person: no photos, no screenshots, no forwarding.');

export function addContactScreen(app) {
  const client = app.client;
  const here = app.current; // each step below waits; see App.go
  const title = h('input', { type: 'text', dir: 'auto', maxlength: MAX_TITLE, autocomplete: 'off', placeholder: t('For example, Anna') });

  // one chat per tap: a second tap or Enter while the first is on its way does nothing
  const createBtn = h('button', { type: 'submit' }, t('Create chat'));
  const create = h('form', { class: 'card vstack gap-4', onsubmit: async (e) => {
    e.preventDefault();
    const res = await busy(createBtn, () => newChat(app, { title: title.value.trim() || undefined, via: 'scan' }));
    if (res && app.current === here) app.go('shareKey', { chatId: res.chatId, keyText: res.keyText }, { replace: true });
  } },
  h('h2', null, t('Give my key')),
  h('p', { class: 'text-light' }, t('A new chat is made. Show its code to the other person, or send them the key as text through a channel you trust.')),
  h('label', null, t('Name of the contact (only you see it)'), title),
  createBtn);

  // Masked by CSS, not type="password": Chrome offered to keep a chat key
  // in the user's password manager (and sync it) after Add.
  const key = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', class: 'mono masked', 'aria-label': t('Key') });
  const addBtn = h('button', { type: 'submit', 'data-variant': 'secondary' }, t('Add'));
  const scanBtn = h('button', { type: 'button', onclick: async () => {
    if ('busy' in addBtn.dataset) return;
    const text = await scanQR();
    if (text) add(text.trim(), 'scan');
  } }, t('Scan code'));
  // A key pasted and a key scanned go the same way, one at a time.
  const add = (text, via) => busy(addBtn, () => addKey(text, via), { also: [scanBtn] });
  const addKey = async (text, via) => {
    const info = await app.run(async () => client.inspectKey(text));
    if (!info) return;
    if (info.kind === 'account') {
      toast(t('This is an account key, not a chat key.'), 'danger');
      return;
    }
    if (info.refused) {
      toast(t('This key does not match the chat you already have.'), 'danger');
      return;
    }
    let acceptReplace = false;
    if (info.replaces) {
      acceptReplace = await confirmDialog({
        title: t('Replace a chat?'),
        text: t('This key replaces your chat "{title}". The old chat is kept as history.', { title: isolate(info.replaces.title || '') }),
        yes: t('Replace'),
      });
      if (!acceptReplace) return;
    }
    // a hidden chat comes back with its key; any other one is already here
    const hidden = info.existing && client.listChats().some((c) => c.id === info.existing && c.left);
    let queued = false;
    const res = await app.run(() => client.addContact({ keyText: text, via, acceptReplace }).catch((e) => {
      queued = e?.code === 'queued';
      throw e;
    }));
    // no connection: the key is kept and added once there is one (the toast says so)
    if (queued && app.current === here) app.back();
    if (!res) return;
    if (hidden) toast(t('The chat is back.'), 'success');
    else if (info.existing) toast(t('You already have this chat.'));
    // the old chat's history can go on above the new one (plan 3.8, point 4)
    if (acceptReplace && info.replaces?.chatId && await confirmDialog({
      title: t('Show the old chat above the new one?'),
      text: t('The history of "{title}" is shown above the first message of the new chat, on this device only.', { title: isolate(info.replaces.title || '') }),
      yes: t('Show it'), no: t('Not now'),
    })) {
      await app.run(async () => {
        const a = await client.archiveChat(info.replaces.chatId);
        await client.attachArchive(res.chatId, a.id);
      });
    }
    if (app.current === here) app.go('chat', { chatId: res.chatId }, { replace: true });
  };

  const take = h('form', { class: 'card vstack gap-4', onsubmit: (e) => {
    e.preventDefault();
    if (key.value.trim()) add(key.value.trim(), 'text');
  } },
  h('h2', null, t('Add a key I got')),
  h('div', { class: 'hstack gap-2 wrap' }, scanBtn),
  h('label', null, t('Paste key'), key),
  addBtn);

  return h('section', { class: 'screen vstack gap-4' }, app.header(t('Add contact')), create, take);
}

/** Hands over the key of a direct chat until the other side's hello arrives. */
export function shareKeyScreen(app, { chatId, keyText }) {
  const client = app.client;
  let text = keyText;
  let pending = false;
  try {
    pending = !text && client.getChat(chatId).pending;
    text = text || client.chatKeyText(chatId);
  } catch {
    text = null;
  }
  // The other side's hello arrives as a message, and the key is never shown
  // again. A chat still being made shows its key once it is made.
  const joined = (e) => {
    if (e?.chatId && e.chatId !== chatId) return;
    try {
      const c = client.getChat(chatId);
      if (pending) {
        // made: its key; not made for good (the server refused it): the chat says so
        if (!c.pending) app.go(c.deleted ? 'chat' : 'shareKey', { chatId }, { replace: true });
        return;
      }
      if (!c.canShowKey) {
        // Hide the code if it is still on screen.
        document.querySelectorAll('dialog[open]').forEach((d) => d.close());
        app.go('chat', { chatId }, { replace: true });
      }
    } catch {
      // The chat is gone.
    }
  };
  for (const ev of ['chats-changed', 'message', 'messages-changed']) app.listen(ev, joined);
  if (pending) {
    return h('section', { class: 'screen vstack gap-4' }, app.header(t('Give my key')),
      h('p', null, t('The chat is made as soon as the server can be reached. Its key is shown here then.')),
      h('button', { type: 'button', onclick: () => app.go('chat', { chatId }, { replace: true }) }, t('Open chat')));
  }
  if (!text) {
    return h('section', { class: 'screen vstack gap-4' }, app.header(t('Key')),
      h('p', null, t('The other person has joined: the key is no longer shown.')),
      h('button', { type: 'button', onclick: () => app.go('chat', { chatId }, { replace: true }) }, t('Open chat')));
  }
  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('Give my key')),
    h('div', { class: 'card vstack gap-4' },
      h('div', { role: 'alert', 'data-variant': 'warning' }, CHAT_QR_WARNING()),
      h('div', { class: 'hstack gap-2 wrap' },
        h('button', { type: 'button', onclick: () => showQR({ title: t('Chat code'), text, warning: CHAT_QR_WARNING() }) }, t('Show code')),
        h('button', { type: 'button', 'data-variant': 'secondary', onclick: async (e) => {
          const btn = e.currentTarget;
          const ok = await confirmDialog({
            title: t('Copy the key as text?'),
            text: t('Send it only through a channel you trust. Whoever gets the text can read the chat.'),
            yes: t('Copy'),
          });
          if (!ok) return;
          if (await copyText(text)) {
            doneIn(btn, t('Copied.'));
            // The key left as text: the chat says so from now on.
            client.keyGivenAsText(chatId).catch((e) => console.error('marking the key as given as text', e));
          } else toast(t('Copying failed.'), 'danger');
        } }, t('Copy key as text'))),
      h('p', { class: 'text-light' }, t('Once the other person adds the key, the chat opens and the key is never shown again.')),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => app.go('chat', { chatId }, { replace: true }) }, t('Open chat'))));
}
