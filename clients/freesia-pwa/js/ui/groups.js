// Groups (plan 5.4, screen 6): creating one, its members, inviting
// contacts and recreating it without a member.

import { h, userText, isolateList } from './dom.js';
import { t } from '../i18n.js';
import { busy, madeChat, toast } from './feedback.js';
import { memberPicture } from './pictures.js';
import { MAX_GROUP_TITLE } from '../client.js';

export function newGroupScreen(app) {
  const here = app.current; // making the group waits for the server; see App.go
  const title = h('input', { type: 'text', required: true, dir: 'auto', maxlength: MAX_GROUP_TITLE, autocomplete: 'off' });
  const createBtn = h('button', { type: 'submit' }, t('Create group'));
  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('New group')),
    h('form', { class: 'card vstack gap-4', onsubmit: async (e) => {
      e.preventDefault();
      // one group per tap
      const res = await busy(createBtn, () => madeChat(app, () => app.client.createGroup(title.value.trim())));
      // made later (no connection): its chat, which says it waits, not a second group
      if (res && app.current === here) app.go(res.queued ? 'chat' : 'inviteMembers', { chatId: res.chatId }, { replace: true });
    } },
    h('label', null, t('Title'), title),
    createBtn));
}

/** A form of contact checkboxes; on submit, onSubmit(chat ids) runs with the button busy. */
function contactPicker(contacts, { submit, onSubmit }) {
  const boxes = contacts.map((c) => ({ c, box: h('input', { type: 'checkbox' }) }));
  const btn = h('button', { type: 'submit', class: 'mt-4' }, submit);
  // busy until onSubmit has finished: one invitation per contact, not two
  return h('form', { class: 'card vstack gap-2', onsubmit: (e) => {
    e.preventDefault();
    busy(btn, () => onSubmit(boxes.filter((b) => b.box.checked).map((b) => b.c.chatId)));
  } },
  contacts.length ? null : h('p', { class: 'text-light' }, t('No contacts yet.')),
  boxes.map(({ c, box }) => h('label', { class: 'hstack gap-2' }, box, userText('span', c.title || t('Contact')))),
  btn);
}

export function inviteMembersScreen(app, { chatId }) {
  const client = app.client;
  const here = app.current;
  const memberChats = new Set(client.members(chatId).members.flatMap((m) => m.contacts.map((c) => c.chatId)));
  const contacts = client.contacts().filter((c) => !memberChats.has(c.chatId));
  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('Invite contacts')),
    h('p', { class: 'text-light' }, t('Each selected contact gets an invitation in your direct chat. They join when they accept it.')),
    contactPicker(contacts, { submit: t('Invite'), onSubmit: async (ids) => {
      let sent = 0;
      for (const id of ids) if (await app.run(() => client.inviteToGroup(chatId, id)) !== undefined) sent++;
      if (sent) toast(t('Invitations sent.'), 'success');
      if (app.current === here) app.go('chat', { chatId }, { replace: true });
    } }));
}

export function membersScreen(app, { chatId }) {
  let list = { members: [], lookAlike: [] };
  try {
    list = app.client.members(chatId);
  } catch (e) {
    app.run(() => { throw e; });
  }
  const alike = new Set(list.lookAlike.flat().map((r) => r.from).filter(Boolean));
  const items = list.members.map((m) => {
    const contacts = m.contacts.map((c) => c.title).filter(Boolean);
    return h('li', { class: 'member' },
      memberPicture(app.client, chatId, m.from),
      userText('strong', m.name || t('Unknown')),
      m.own ? h('span', { class: 'badge', 'data-variant': 'secondary' }, t('you')) : null,
      contacts.length ? h('span', { class: 'text-light' }, ` (${isolateList(contacts)})`) : (!m.own ? h('span', { class: 'badge', 'data-variant': 'warning' }, t('author not confirmed')) : null),
      m.contested || alike.has(m.from) ? h('span', { class: 'badge', 'data-variant': 'danger' }, t('name looks like another member')) : null);
  });
  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('Members')),
    h('ul', { class: 'members vstack gap-2' }, items),
    h('p', { class: 'text-light' }, t('A member is confirmed when they are also your contact. Messages from other members are marked "author not confirmed".')));
}

/** Recreates a group without some members; `leak`: after a leak, with every member allowed to stay. */
export function recreateScreen(app, { chatId, leak = false }) {
  const client = app.client;
  const here = app.current;
  const choices = client.members(chatId).members.filter((m) => !m.own).map((m) => ({ m, box: h('input', { type: 'checkbox' }) }));
  const recreate = h('button', { type: 'submit', class: 'mt-4' }, t('Recreate group'));
  return h('section', { class: 'screen vstack gap-4' },
    app.header(leak ? t('Recreate group') : t('Recreate without a member')),
    leak
      ? h('p', { class: 'text-light' }, t('A new group is made, and the members who are your contacts are asked to move to it. Select members to leave out, if any.'))
      : h('p', { class: 'text-light' }, t('A member cannot be removed from a group. Instead, a new group is made without the members you select, and the others are asked to move to it.')),
    // busy until the group is made: a second tap does not make two
    h('form', { class: 'card vstack gap-2', onsubmit: (e) => {
      e.preventDefault();
      const exclude = choices.filter((c) => c.box.checked).map((c) => c.m.from);
      if (!exclude.length && !leak) return;
      busy(recreate, async () => {
        // offline: the new group, made once the server can be reached (`queued`)
        const res = await madeChat(app, () => client.recreateGroup(chatId, { exclude }));
        if (!res) return;
        // a deleted group's history is shown above the new one (plan 3.8)
        const archive = client.getChat(chatId).archive;
        if (leak && archive) await app.run(() => client.attachArchive(res.chatId, archive));
        if (app.current !== here) return;
        if (leak) app.back();
        else app.go('chat', { chatId: res.chatId }, { replace: true });
      });
    } },
    choices.map(({ m, box }) => h('label', { class: 'hstack gap-2' }, box, userText('span', m.name || t('Unknown')))),
    recreate));
}
