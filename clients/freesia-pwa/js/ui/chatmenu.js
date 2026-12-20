// The chat's menu (plan 5.4, screen 4).

import { h, chatTitle, isReadOnly } from './dom.js';
import { t } from '../i18n.js';
import { showQR } from './qr.js';
import { pushSettings } from './push.js';
import { MAX_TITLE, MAX_GROUP_TITLE } from '../client.js';
import { confirmDialog, modal, promptDialog } from './dialogs.js';
import { newChat, toast } from './feedback.js';
import { exportHistory, pickArchive } from './archives.js';

export async function chatMenu(app, chat, reload) {
  const client = app.client;
  const items = [];
  const add = (label, fn, variant) => items.push({ label, fn, variant });
  const live = !isReadOnly(chat);
  // The actions below wait for a server: the one that ends the chat closes
  // its screen only if it is still there (see App.go).
  const shown = () => app.current.name === 'chat' && app.current.params.chatId === chat.id;
  const leaveScreen = () => { if (shown()) app.back(); };
  const archive = chat.pending ? null : await client.chatArchive(chat.id).catch(() => null);

  if (chat.kind === 'group') {
    add(t('Members'), () => app.go('members', { chatId: chat.id }));
    if (live) {
      add(t('Invite contacts'), () => app.go('inviteMembers', { chatId: chat.id }));
      add(t('Show group QR code'), () => showQR({
        title: t('Group QR code'), text: client.groupKeyText(chat.id),
        warning: t('Whoever sees this code can read the group and write to it. Do not photograph it or forward it.'),
      }));
      add(t('Rename group'), async () => {
        const v = await promptDialog({ title: t('Rename group'), label: t('Title'), value: chat.title || '', ok: t('Save'), maxlength: MAX_GROUP_TITLE });
        if (v && v.trim()) await app.run(() => client.renameGroup(chat.id, v.trim()));
      });
      add(t('Recreate without a member'), () => app.go('recreate', { chatId: chat.id }));
      add(t('Leave group'), async () => {
        if (await confirmDialog({ title: t('Leave group?'), text: t('You stop receiving its messages. You can rejoin later with an invitation or its code.'), yes: t('Leave'), danger: true })) {
          await app.run(() => client.leave(chat.id));
          leaveScreen();
        }
      }, 'danger');
    }
    if (chat.owner && !chat.deleted) {
      add(t('Delete group'), async () => {
        if (await confirmDialog({ title: t('Delete group?'), text: t('The group and its files are deleted on the server for every member. Each device keeps the history it has.'), yes: t('Delete'), danger: true })) {
          deletedToast(await app.run(() => client.deleteChat(chat.id)));
          leaveScreen();
        }
      }, 'danger');
    }
  } else {
    if (!chat.pending) add(t('Rename contact'), () => renameContact(app, chat));
    if (live && chat.canShowKey) add(t('Show the key again'), () => app.go('shareKey', { chatId: chat.id }));
    if (live) {
      // a chat replaced already, or whose replacement waits for the server, is not replaced again
      if (!chat.replaced) {
        add(t('Replace with a new key'), async () => {
          if (await confirmDialog({ title: t('Replace this chat?'), text: t('Use this if the key may have leaked. A new chat is made and its key must reach the other person in person or through a trusted channel.'), yes: t('Replace') })) {
            const res = await newChat(app, { title: chat.title, replaces: chat.id });
            if (res && shown()) app.go('shareKey', { chatId: res.chatId, keyText: res.keyText }, { replace: true });
          }
        });
      }
      add(t('Hide chat'), async () => { if (await hideChat(app, chat)) leaveScreen(); });
    }
    add(t('Delete chat'), async () => { if (await deleteChat(app, chat)) leaveScreen(); }, 'danger');
  }
  // a server with push off: nothing to offer (plan 4.5)
  if (live && client.pushOffered(chat.server)) add(t('Notifications'), () => pushSettings(app, chat.id));
  if (!chat.pending) {
    add(t('Export history'), () => exportHistory(app, chat));
    add(archive ? t('Attach another archive') : t('Attach an archive'), async () => {
      const id = await pickArchive(app);
      if (id && await app.run(async () => { await client.attachArchive(chat.id, id); return true; })) {
        toast(t('The archive is shown above the first message of the chat.'));
      }
    });
    if (archive) add(t('Detach the archive'), () => app.run(() => client.detachArchive(chat.id)));
  }
  if (!chat.deleted) {
    add(t('Free space taken by files'), async () => {
      const kept = await app.run(() => client.freeFileSpace(chat.id));
      if (kept === undefined) return;
      toast(kept ? t('Files that are no longer on the server stayed on this device. The others were removed.') : t('Downloaded files of this chat were removed from this device.'));
      reload();
    });
    add(t('Download all files'), async () => {
      toast(t('Downloading the files of this chat…'));
      const n = await app.run(() => client.downloadAllFiles(chat.id));
      if (n === undefined) return;
      toast(n ? t('The files of this chat are on this device.') : t('All files of this chat are already on this device.'));
    });
  }
  // a group's files box can be emptied only with the owner token
  if (!chat.deleted && (chat.kind === 'direct' || chat.owner)) {
    add(t('Delete files on the server'), async () => {
      if (!await confirmDialog({
        title: t('Delete files on the server?'),
        text: t('The files of this chat are deleted on the server for every participant. The messages stay, but nobody can download these files any more. Copies already downloaded stay on each device.'),
        yes: t('Delete'), danger: true,
      })) return;
      if (await app.run(async () => { await client.deleteServerFiles(chat.id); return true; })) {
        toast(t('The files of this chat were deleted on the server.'));
      }
    }, 'danger');
  }

  return menuSheet(chatTitle(chat), items);
}

/**
 * A menu as a sheet at the bottom of the screen; the actions that delete
 * or leave come last, in red. The chosen action runs once the sheet has
 * gone: a dialog or a screen it opens does not come in under a sheet
 * still sliding away.
 */
export async function menuSheet(title, items) {
  const ordered = [...items.filter((i) => i.variant !== 'danger'), ...items.filter((i) => i.variant === 'danger')];
  const chosen = await modal((close, dialog) => {
    dialog.classList.add('sheet');
    return h('div', { class: 'menu' },
      h('h3', { dir: 'auto' }, title),
      h('div', { class: 'menu-rows' }, ordered.map((i) => h('button', {
        type: 'button', class: 'ghost', 'data-variant': i.variant === 'danger' ? 'danger' : undefined, onclick: () => close(i),
      }, i.label))),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Close')));
  });
  return chosen?.fn();
}

/**
 * The menu of a contact on the Contacts screen: rename, hide and delete,
 * the same actions as in the chat's own menu, without leaving the list.
 */
export function contactMenu(app, chat) {
  const items = [];
  const add = (label, fn, variant) => items.push({ label, fn, variant });
  add(t('Open chat'), () => app.go('chat', { chatId: chat.id }));
  add(t('Rename contact'), () => renameContact(app, chat));
  // as in the chat's own menu: only a chat that is still in use
  if (!isReadOnly(chat)) add(t('Hide chat'), () => hideChat(app, chat));
  if (!chat.deleted) add(t('Delete chat'), () => deleteChat(app, chat), 'danger');
  return menuSheet(chatTitle(chat), items);
}

/** Hides a direct chat once the user agrees; resolves true once it is hidden. */
async function hideChat(app, chat) {
  if (!await confirmHide()) return false;
  return !!(await app.run(async () => { await app.client.hide(chat.id); return true; }));
}

/** Deletes a direct chat once the user agrees; resolves true once it is deleted. */
async function deleteChat(app, chat) {
  if (!await confirmDelete()) return false;
  const res = await app.run(() => app.client.deleteChat(chat.id));
  deletedToast(res);
  return !!res;
}

/** After a deletion: where the chat's history went (plan 3.8). */
function deletedToast(res) {
  if (res?.archive) toast(t('The chat was deleted. Its history stays on this device, in Archives.'));
}

/**
 * Asks for a contact's new name and saves it in the account (only the
 * user's own devices see it); resolves true once it is saved.
 */
async function renameContact(app, chat) {
  const v = await promptDialog({
    title: t('Rename contact'), label: t('Name of the contact (only you see it)'), value: chat.title || chat.peerName || '',
    ok: t('Save'), maxlength: MAX_TITLE,
  });
  const title = v?.trim();
  if (!title || title === chat.title) return false;
  return !!(await app.run(async () => { await app.client.renameContact(chat.id, title); return true; }));
}

/** Asks before hiding a direct chat; resolves true on yes. */
export function confirmHide() {
  return confirmDialog({ title: t('Hide this chat?'), text: [
    t('Adding the same key again brings it back under the same identity.'),
    t('While hidden, this chat stops confirming authorship in shared groups, both ways, and invitations sent through it are not seen.'),
  ], yes: t('Hide') });
}

/** Asks before deleting a direct chat on the server; resolves true on yes. */
function confirmDelete() {
  return confirmDialog({ title: t('Delete chat?'), text: t('The chat and its files are deleted on the server for both of you. Each device keeps the history it has.'), yes: t('Delete'), danger: true });
}
