// One chat (plan 5.4, screens 4 and 6): chatScreen() puts together the
// header with the search in this chat and the menu (chatmenu.js), notices,
// the feed (feed.js, its messages in message.js and media.js), the
// composer (composer.js) and the screen's fit to the keyboard
// (viewport.js).

import { h, clear, icon, chatTitle, isIOS, finePointer, dialogOpen, composing, iconButton, isReadOnly, awaitsPeer, keyNote } from './dom.js';
import { t, tn } from '../i18n.js';
import { statusLine } from './status.js';
import { chatMenu } from './chatmenu.js';
import { composer } from './composer.js';
import { feedView } from './feed.js';
import { fitViewport } from './viewport.js';
import { onSearch, searchHit, showPages } from './search.js';

// How long after the last key the chat is searched (ms).
const SEARCH_WAIT = 200;

/** The header: title, search in this chat and the menu. `current()` is the chat view now. */
function chatHeader(app, current, reload) {
  const titleEl = h('span', { dir: 'auto' }, chatTitle(current()));
  const finder = chatFinder(app, () => current().id);
  const searchBtn = iconButton(t('Search in this chat'), icon('magnifying-glass'), { class: 'icon ghost', onclick: () => finder.open() });
  const header = app.header(titleEl, { status: statusLine(app), actions: [
    searchBtn,
    iconButton(t('Chat menu'), icon('dots-three'), { class: 'icon ghost', onclick: () => chatMenu(app, current(), reload) }),
  ] });
  header.append(finder.bar, finder.results);
  finder.attach(header, searchBtn);
  // Cmd+F on Apple devices, Ctrl+F elsewhere, searches the whole chat: the
  // browser's own search finds only the messages loaded so far. Ctrl+F on
  // a Mac stays the text fields' "one character forward"; the key's place
  // (KeyF) works with any keyboard layout.
  const apple = isIOS || /Mac/.test(navigator.platform);
  const find = (e) => {
    if (e.code !== 'KeyF' || e.altKey || e.shiftKey || e.repeat) return;
    if (apple ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return;
    if (dialogOpen()) return;
    e.preventDefault();
    finder.open();
  };
  app.on(document, 'keydown', find);
  return { header, titleEl };
}

/**
 * The search in this chat, in place of the header (as in Telegram): a
 * field with a close button, and the messages found listed under it while
 * the user types, over the feed down to the keyboard. A found message
 * opens the chat at it. Escape or the close button ends the search; the
 * field is a search field and its name has no "name" in it, so iOS
 * offers no contact to fill in.
 */
function chatFinder(app, chatId) {
  let header = null;
  let opener = null; // the search button, which takes the focus back
  // not searchInput(): typing in a chat goes to its message field
  const field = h('input', {
    type: 'search', enterkeyhint: 'search', autocomplete: 'off', dir: 'auto',
    placeholder: t('Search in this chat'), 'aria-label': t('Search in this chat'),
  });
  const results = h('div', { class: 'chat-find-results', hidden: true });
  const search = onSearch(app, field, async (q, current) => {
    if (!q) {
      clear(results);
      results.hidden = true;
      return;
    }
    const id = chatId();
    const found = await app.run(() => app.client.search(q, { chatId: id }));
    if (!current() || !found) return;
    clear(results);
    results.hidden = false;
    // how many, as the chat list's search shows
    results.append(h('p', { class: 'text-light' }, found.total ? tn('{n} messages found', found.total) : t('Nothing found.')));
    showPages(results, found, (after) => app.run(() => app.client.search(q, { chatId: id, after })),
      (m) => searchHit(m, () => app.go('chat', { chatId: id, focus: m.seq }, { replace: true })), current, results);
  }, SEARCH_WAIT);
  const close = () => {
    if (!header?.classList.contains('finding')) return;
    search.cancel();
    field.value = '';
    clear(results);
    results.hidden = true;
    header.classList.remove('finding');
    bar.hidden = true;
    document.removeEventListener('keydown', escape, true);
    if (finePointer()) opener?.focus({ preventScroll: true });
  };
  // Escape ends the search wherever the focus is in it, before it could
  // take the user back to the chat list
  const escape = (e) => {
    if (e.key !== 'Escape' || composing(e) || dialogOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const bar = h('div', { class: 'chat-find', hidden: true },
    icon('magnifying-glass'), field,
    iconButton(t('Close'), icon('x'), { class: 'icon ghost', onclick: close }));
  // Enter searches at once (on a phone it also hides the keyboard:
  // enterHidesKeyboard() in keys.js)
  field.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || composing(e)) return;
    e.preventDefault();
    if (field.value.trim()) search.now();
  });
  app.onLeave(() => document.removeEventListener('keydown', escape, true));
  return {
    bar, results,
    attach(bar, button) { header = bar; opener = button; },
    open() {
      if (!header) return;
      if (!header.classList.contains('finding')) {
        header.classList.add('finding');
        bar.hidden = false;
        document.addEventListener('keydown', escape, true);
      }
      field.focus({ preventScroll: true });
      field.select();
    },
  };
}

function notices(app, chat) {
  const out = [];
  if (awaitsPeer(chat) && !isReadOnly(chat)) {
    out.push(h('div', { role: 'alert', class: 'vstack gap-2' },
      h('span', null, t('Waiting for the other person to add the key of this chat.')),
      h('div', null, h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => app.go('shareKey', { chatId: chat.id }) }, t('Show the key again')))));
  }
  if (chat.thirdParticipant) {
    out.push(h('div', { role: 'alert', 'data-variant': 'danger' }, t('Someone else knows the key of this chat: a third participant wrote here.')));
  }
  return out;
}

export function chatScreen(app, { chatId, focus }) {
  const client = app.client;
  let chat;
  try {
    chat = client.getChat(chatId);
  } catch {
    app.back();
    return null;
  }
  let writer = null; // the composer
  // nothing but reactions is new: the chat opens at the message they are on
  const { reacted } = chat;
  const toReaction = focus === undefined && chat.unread > 0 && reacted.reduce((n, x) => n + x.n, 0) === chat.unread;
  if (toReaction) focus = reacted.at(-1).seq;
  const { feed, startNote, olderBtn, list, scroller, keeper, over, built, shown } = feedView(app, chatId, {
    group: chat.kind === 'group', focus, startText: () => keyNote(chat), cover: () => writer?.el.offsetHeight || 0,
    writable: () => !isReadOnly(chat), onAnswer: (a) => writer.answer(a), reacted, toReaction,
  });
  const { header, titleEl } = chatHeader(app, () => chat, () => feed.reload());

  // What the chat's record says around the feed: the title, the notices
  // above it and the note on the key. While the chat is open, the other
  // person may join, a third one write, or another of the user's devices
  // give the key as text.
  let above = notices(app, chat);
  const noticeState = () => [awaitsPeer(chat), isReadOnly(chat), chat.thirdParticipant].join();
  let state = noticeState();
  const changed = (e) => {
    if (e.chatId && e.chatId !== chatId) return;
    try {
      chat = client.getChat(chatId);
    } catch {
      app.back();
      return;
    }
    titleEl.textContent = chatTitle(chat);
    feed.showNote();
    writer.update(chat);
    screen.classList.toggle('read-only', isReadOnly(chat));
    if (noticeState() === state) return;
    state = noticeState();
    above.forEach((el) => el.remove());
    above = notices(app, chat);
    scroller.prepend(...above);
    keeper.fit();
  };
  app.listen('chats-changed', changed);
  // Only these messages change the record so; reading it for each of the
  // thousands a first sync brings would be slow.
  app.listen('message', (e) => { if (['hello', 'meta'].includes(e.message.type) || e.message.warning) changed(e); });

  feed.reload();
  // the screen comes in with its messages, at its end or at the message to show
  app.ready(built);
  app.shown(shown);
  // the "↓" button and the like float over the composer, which moves the feed when it grows
  writer = composer(app, chat, () => feed.sent(), feed);
  const bottom = writer.el;
  bottom.append(...over);
  scroller.append(...above, h('div', { class: 'feed-wrap' }, olderBtn, startNote, list));
  const screen = h('section', { class: isReadOnly(chat) ? 'screen chat read-only' : 'screen chat' }, header, scroller, bottom);
  // The feed scrolls under the header and the composer: its padding is
  // their heights. Any change of them or of the scroller keeps the feed's
  // bottom edge in place.
  const sizes = new ResizeObserver(() => {
    screen.style.setProperty('--bar-h', `${header.offsetHeight}px`);
    screen.style.setProperty('--composer-h', `${bottom.offsetHeight}px`);
    keeper.fit();
  });
  for (const el of [header, bottom, scroller]) sizes.observe(el);
  app.onLeave(() => sizes.disconnect());
  fitViewport(app, screen, scroller, bottom, writer.field);
  return screen;
}

