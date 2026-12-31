// The chat list with search across all chats (plan 5.4, screen 3).

import { h, clear, userText, icon, iconButton, chatTitle, isolate, isolateList, stateBadge, coarsePointer } from './dom.js';
import { t, tn, formatListTime, formatFullTime } from '../i18n.js';
import { statusLine } from './status.js';
import { accountNotices } from './master.js';
import { contactMenu } from './chatmenu.js';
import { busy } from './feedback.js';
import { animate, enter, fadeIn, MOTION, pop } from './motion.js';
import { avatar } from './pictures.js';
import { reactionText } from './answers.js';
import { searchInput, onSearch, searchHit, showPages } from './search.js';

function badges(c) {
  const out = [];
  const state = stateBadge(c);
  if (state) out.push(state);
  if (c.unread) out.push(h('span', { class: 'badge count' }, String(c.unread)));
  return out;
}

/** The last message of a chat in its row; of a reaction the emoji, crossed out when it was taken back, and the text it is on. */
function preview(c) {
  const p = c.preview;
  const attrs = { class: 'chat-preview text-light' };
  if (p?.type !== 'reaction') return userText('span', previewText(c), attrs);
  const emoji = reactionText(p.text);
  const words = p.on === false ? t('Reaction taken back: {emoji}', { emoji }) : t('Reaction: {emoji}', { emoji });
  // cut at the end of the text, whichever way it is read
  return h('span', { ...attrs, dir: p.of ? 'auto' : null }, h('span', { class: p.on === false ? 'emoji gone' : 'emoji', role: 'img', 'aria-label': words, title: words }, emoji), p.of ? ` “${p.of}”` : '');
}

function previewText(c) {
  const p = c.preview;
  if (!p) return '';
  if (p.text) return p.text;
  if (p.type === 'file') return t('File: {name}', { name: isolate(p.name || '') });
  if (p.type === 'invite') return t('Invitation to a group');
  return '';
}

// How long after the last key the messages are searched (ms).
const SEARCH_WAIT = 200;

export function chatsScreen(app) {
  const client = app.client;
  const list = h('ul', { class: 'chat-list' });
  const invitations = h('div', { class: 'vstack gap-2', hidden: true });
  const search = searchInput(app, t('Search messages'));
  const results = h('div', { class: 'vstack gap-2', hidden: true });

  // One row per chat, kept by its id: an update changes the rows in place,
  // so the focus stays on its row; a row that moves glides to its new place
  // (FLIP), a new one comes in, a count that grows pops. Nothing moves on
  // the first render.
  const rows = new Map(); // chat id -> {li, btn, unread}
  let first = true;
  // chats with notifications turned off on this device: a crossed-out bell
  // after the name
  let off = new Set();
  const rowContent = (c) => [
    avatar(app.client, c),
    h('span', { class: 'chat-main' },
      h('span', { class: 'chat-top' },
        h('span', { class: 'chat-name' },
          userText('strong', chatTitle(c), { class: 'chat-title' }),
          off.has(c.id) ? h('span', { class: 'chat-mute', title: t('Notifications are off'), 'aria-label': t('Notifications are off'), role: 'img' }, icon('bell-slash')) : null),
        c.lastTs ? h('time', { class: 'text-light', dir: 'auto', title: formatFullTime(c.lastTs), datetime: new Date(c.lastTs).toISOString() }, formatListTime(c.lastTs)) : null),
      h('span', { class: 'chat-bottom' },
        preview(c),
        h('span', { class: 'hstack gap-1' }, badges(c)))),
  ];
  const renderList = () => {
    // A hidden direct chat and a group the user left are no longer shown
    // here (draft "Deleting Chats"); the Contacts screen still lists a
    // hidden contact, and an invitation brings a group back. A deleted
    // chat stays until its history is an archive (plan 3.8).
    const chats = client.listChats().filter((c) => !c.left && !c.archived);
    if (!chats.length) {
      rows.clear();
      clear(list);
      list.append(h('li', { class: 'empty' },
        h('img', { src: 'icons/mark.svg', alt: '', width: 72, height: 72, class: 'mark' }),
        h('p', { class: 'text-light' }, t('No chats yet. Add a contact to start.')),
        h('button', { type: 'button', onclick: () => app.go('addContact') }, t('Add contact'))));
      return;
    }
    list.querySelector(':scope > .empty')?.remove();
    const moving = !first && !list.hidden && list.isConnected;
    const before = new Map();
    if (moving) for (const [id, r] of rows) before.set(id, r.li.getBoundingClientRect().top);
    const focused = document.activeElement;
    const order = [];
    const fresh = [];
    const pops = [];
    const keep = new Set();
    for (const c of chats) {
      let r = rows.get(c.id);
      if (!r) {
        const id = c.id;
        // the row stays pressed while the chat is prepared (app.ready)
        const btn = h('button', { type: 'button', onclick: () => { btn.classList.add('opening'); app.go('chat', { chatId: id }); } });
        // a right click (a long press on Android) on a direct chat: the
        // contact's menu, as on the Contacts screen
        btn.addEventListener('contextmenu', (e) => {
          let chat;
          try { chat = client.getChat(id); } catch { return; }
          if (chat.kind !== 'direct' || chat.pending) return;
          e.preventDefault();
          contactMenu(app, chat);
        });
        r = { li: h('li', null, btn), btn, unread: 0 };
        rows.set(id, r);
        fresh.push(r.li);
      }
      r.btn.className = c.unread ? 'chat-item unread' : 'chat-item';
      r.btn.replaceChildren(...rowContent(c));
      if (c.unread > r.unread && !fresh.includes(r.li)) pops.push(r.btn.querySelector('.badge.count'));
      r.unread = c.unread;
      keep.add(c.id);
      order.push(r.li);
    }
    for (const [id, r] of rows) {
      if (keep.has(id)) continue;
      r.li.remove();
      rows.delete(id);
    }
    // in order, moving only the rows out of place
    let prev = null;
    for (const li of order) {
      const want = prev ? prev.nextSibling : list.firstChild;
      if (want !== li) list.insertBefore(li, want);
      prev = li;
    }
    // a row that moved took the focus with it out of the page for a moment
    if (focused && focused !== document.activeElement && list.contains(focused)) focused.focus({ preventScroll: true });
    if (moving) {
      for (const [id, top] of before) {
        const r = rows.get(id);
        if (!r) continue;
        const dy = top - r.li.getBoundingClientRect().top;
        if (Math.abs(dy) > 1) animate(r.li, [{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: MOTION.d3, easing: MOTION.std });
      }
      for (const li of fresh) enter(li);
      for (const b of pops) pop(b);
    }
    first = false;
  };

  // Drawn again when the chats change too: a group joined later (Join
  // offline answers `queued`) takes its invitation away. Only when the
  // invitations differ, so that a Join still at work keeps its button.
  // One reading at a time, and one more for all calls meanwhile: reading
  // the invitations reads every direct chat's, and a reconnection changes
  // the chats once for each box (review 17).
  let drawn = null;
  let reading = false;
  let again = false;
  const renderInvitations = async () => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        await drawInvitations();
      } while (again);
    } finally {
      reading = false;
    }
  };
  const drawInvitations = async () => {
    const pending = await app.run(() => client.pendingInvitations());
    const ids = pending && JSON.stringify(pending.map((i) => [i.ids || i.id, i.title, i.differs, i.from?.length]));
    if (pending && ids === drawn) return;
    drawn = pending ? ids : null;
    clear(invitations);
    invitations.hidden = !pending?.length;
    if (!pending) return;
    for (const inv of pending) {
      // role status: a screen reader tells of it without breaking in
      invitations.append(h('div', { role: 'status', class: 'invitation' },
        h('div', { class: 'vstack gap-1' },
          h('strong', null, t('Invitation to a group')),
          userText('span', inv.title || t('Group')),
          from(inv) ? h('span', { class: 'text-light' }, t('From: {name}', { name: from(inv) })) : null,
          inv.replaces ? h('span', { class: 'text-light' }, t('It replaces the group "{title}".', { title: isolate(inv.replaces.title || '') })) : null,
          inv.exclude?.length ? h('span', { class: 'text-light' }, t('Without: {names}', { names: isolateList(inv.exclude.map((x) => x.name || '?')) })) : null),
        inv.differs ? h('span', { class: 'invitation-server' }, t('Invitations to this group name different servers. Ask the members which one is right. This one: {server}', { server: isolate(inv.server) })) : null,
        actions(inv)));
    }
  };
  // everyone who invited the user to the group, by the names the user gave them
  const from = (inv) => isolateList((inv.from || []).map((f) => f.title).filter(Boolean));
  const here = app.current; // joining waits for the group's server; see App.go
  // Join and Decline: one answer, once; the other button waits meanwhile.
  // Decline answers every contact's invitation to the group at this server.
  const actions = (inv) => {
    // offline: `queued`, shown as a warning; the group is joined once its server can be reached
    const join = h('button', { type: 'button', onclick: () => busy(join, () => app.run(async () => {
      const { chatId } = await client.acceptInvitation(inv.id).catch((e) => {
        if (e?.code === 'queued') renderInvitations();
        throw e;
      });
      renderInvitations();
      if (app.current === here) app.go('chat', { chatId });
    }), { also: [decline] }) }, t('Join'));
    const decline = h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => busy(decline, () => app.run(async () => {
      await client.declineInvitation(inv.ids || inv.id);
      renderInvitations();
    }), { also: [join] }) }, t('Decline'));
    return h('div', { class: 'hstack gap-2' }, join, decline);
  };

  // While results are shown the field stays under the bar, with a button
  // that ends the search, however far the results were scrolled.
  const endSearch = () => {
    search.value = '';
    finder.now();
    if (coarsePointer()) search.blur(); // the keyboard goes too
    window.scrollTo({ top: 0 });
  };
  const close = iconButton(t('Close'), icon('x'), { class: 'icon ghost', hidden: true, onclick: endSearch });
  const searchRow = h('div', { class: 'list-search' }, search, close);
  const searching = () => {
    const on = !!search.value.trim();
    searchRow.classList.toggle('searching', on);
    close.hidden = !on;
  };
  search.addEventListener('input', searching);
  const finder = onSearch(app, search, async (q, current) => {
    searching();
    list.hidden = !!q;
    results.hidden = !q;
    if (!q) return;
    const found = await app.run(() => client.search(q));
    if (!current()) return;
    clear(results);
    if (!found) return;
    results.append(h('p', { class: 'text-light' }, tn('{n} messages found', found.total)));
    const titles = new Map(client.listChats().map((c) => [c.id, chatTitle(c)]));
    showPages(results, found, (after) => app.run(() => client.search(q, { after })),
      (m) => searchHit(m, () => app.go('chat', { chatId: m.chatId, focus: m.seq }), titles.get(m.chatId) || ''), current);
    fadeIn(results);
  }, SEARCH_WAIT);

  // A chat read for the first time brings thousands of messages: the list is
  // drawn for all that came since the last frame, not for each.
  let frame = 0;
  const renderSoon = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      if (client.signedIn) renderList();
    });
  };
  app.onLeave(() => cancelAnimationFrame(frame));
  app.listen('chats-changed', renderList);
  // only when the set of chats differs: a sync changes the chats without
  // joining or leaving any, and new messages change their order, which
  // the key leaves out; a contact hidden on another device drops its
  // invitations (review 18), and a deleted one reads them again
  let listed = null;
  app.listen('chats-changed', () => {
    const now = JSON.stringify(client.listChats().map((c) => [c.id, !!c.pending, c.title, c.left, c.deleted])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
    if (now === listed) return;
    listed = now;
    renderInvitations();
  });
  app.listen('message', renderSoon);
  app.listen('invitation', renderInvitations);
  renderList();
  if (app.push) {
    const set = (s) => { off = s; renderList(); };
    app.onLeave(app.push.onOffChange(set));
    // the screen comes in with the bells already in place
    app.ready(app.push.offSet().then(set));
  }
  // the screen comes in with its invitations, so the list does not move down after
  app.ready(renderInvitations());
  // Archives are listed apart (plan 5.4, screen 3): a way to them under the
  // chats, once there is one.
  const archivesLink = h('button', { type: 'button', class: 'ghost archives-link', hidden: true, onclick: () => app.go('archives') });
  const renderArchives = async () => {
    const all = await client.listArchives().catch(() => null);
    archivesLink.hidden = !all?.length;
    archivesLink.textContent = all?.length ? t('Archives ({n})', { n: all.length }) : '';
  };
  app.listen('archives-changed', renderArchives);
  app.ready(renderArchives());

  const screen = h('section', { class: 'screen chats-screen vstack gap-4' },
    app.header(t('Chats'), { back: false, status: statusLine(app), actions: [
      h('button', { type: 'button', class: 'icon ghost', title: t('Contacts'), 'aria-label': t('Contacts'), onclick: () => app.go('contacts') }, icon('address-book')),
      h('button', { type: 'button', class: 'icon ghost', title: t('Settings'), 'aria-label': t('Settings'), onclick: () => app.go('settings') }, icon('gear-six')),
    ] }),
    accountNotices(app),
    h('div', { class: 'hstack gap-2 wrap' },
      h('button', { type: 'button', onclick: () => app.go('addContact') }, t('Add contact')),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => app.go('newGroup') }, t('New group'))),
    searchRow,
    invitations,
    results,
    list,
    archivesLink);
  // the search sticks right under the bar, whatever the bar's height
  const bar = screen.querySelector('.bar');
  if (bar && typeof ResizeObserver === 'function') {
    const sized = new ResizeObserver(() => screen.style.setProperty('--bar-h', `${bar.offsetHeight}px`));
    sized.observe(bar);
    app.onLeave(() => sized.disconnect());
  }
  return screen;
}
