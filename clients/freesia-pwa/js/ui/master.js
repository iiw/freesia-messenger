// Changing the account key (draft "Changing the Master Secret"): a new key
// after a leak or after the account's invite code was disabled, the screen
// of a device whose account was closed or deleted elsewhere, chats to add
// back, and the chats to replace after a leak.

import { h, userText } from './dom.js';
import { t } from '../i18n.js';
import { keyPanel, keyForm, signOutCard } from './account.js';
import { normaliseInvite } from '../client.js';
import { confirmHide } from './chatmenu.js';
import { confirmDialog, modal, promptDialog } from './dialogs.js';
import { busy, newChat, toast } from './feedback.js';

/** A question with several answers; resolves with the chosen value, or undefined (closed). */
function choice({ title, text, options }) {
  return modal((close) => h('div', { class: 'vstack gap-4' },
    h('h3', null, title),
    (Array.isArray(text) ? text : [text]).map((p) => h('p', null, p)),
    h('footer', { class: 'hstack gap-2 justify-end wrap' },
      options.map(([value, label, variant]) => h('button', {
        type: 'button', 'data-variant': variant || undefined, onclick: () => close(value),
      }, label)))));
}

/** Asks whether another device of the user made a new key; resolves true, false or undefined. */
function askAnotherDevice(text) {
  return choice({
    title: t('Did another of your devices make a new key?'),
    text,
    options: [[true, t('Yes'), 'secondary'], [false, t('No')]],
  });
}

/**
 * The change of the key found the old account box gone: the user says
 * whether another device made a new key. Resolves with false if the
 * question was closed.
 */
async function answerAsk(app) {
  const yes = await askAnotherDevice(t('Your old account box is gone. If another device changed the key, this change is cancelled and you sign in with that key. If not, your new key is used.'));
  if (yes === undefined) return false;
  const r = await app.run(() => app.client.answerMasterChange(yes));
  if (r !== undefined) await afterChange(app, r);
  return true;
}

/** Shows what comes after a step of the change: `v` is the change's view, or null once it ended. */
async function afterChange(app, v) {
  const client = app.client;
  if (client.accountState().stopped) {
    app.reset('stopped');
    return;
  }
  if (!v) {
    toast(t('Your account key was changed.'), 'success');
    app.reset(client.leakChecklist() ? 'leak' : 'chats');
    return;
  }
  if (v.phase === 'save') {
    app.reset('newKey');
    return;
  }
  if (v.phase === 'ask') {
    if (!await answerAsk(app)) app.reset('chats');
    return;
  }
  toast(t('The change goes on when the server can be reached.'), 'warning');
  app.reset('chats');
}

/** Starts a change of the account key: reason 'leak' or 'invite'. */
export function changeKeyScreen(app, { reason = 'leak', invite = '' } = {}) {
  const client = app.client;
  const move = reason === 'invite';
  const code = h('input', { type: 'text', value: invite, required: move, autocomplete: 'off', spellcheck: 'false', dir: 'ltr', class: 'mono' });
  const btn = h('button', { type: 'submit' }, t('Make a new key'));
  const form = h('form', { class: 'card vstack gap-4', onsubmit: async (e) => {
    e.preventDefault();
    const value = code.value.trim();
    if (value && !normaliseInvite(value)) {
      toast(t('The invite code was not accepted.'), 'danger');
      return;
    }
    const v = await busy(btn, () => app.run(() => client.changeMaster({ reason, invite: value ? normaliseInvite(value) : undefined })));
    if (v !== undefined) await afterChange(app, v);
  } },
  move
    ? h('p', null, t('The invite code of your account was disabled, so the server no longer accepts changes to it. A new account box is made with a new code from the server owner, and you get a new account key.'))
    : h('p', null, t('Do this if your account key may have leaked. You get a new key, the old one stops working, and your other devices ask for the new key.')),
  move ? null : h('p', null, t('Afterwards, replace your chats: whoever has the old key can read them.')),
  h('label', null, t('New invite code from the server owner'), code),
  move ? null : h('p', { class: 'text-light' }, t('Use a new code if you have one: the old code leaked with the key.')),
  btn);
  return h('section', { class: 'screen vstack gap-4' },
    app.header(move ? t('Move the account') : t('Change account key')),
    form);
}

/** Step 3: the user saves the new key before the old box is closed. */
export function newKeyScreen(app) {
  const client = app.client;
  const v = client.masterChange();
  if (!v || v.phase !== 'save') return app.leave('chats');
  const saved = h('input', { type: 'checkbox' });
  const next = h('button', { type: 'button', disabled: true, onclick: async () => {
    const r = await busy(next, () => app.run(() => client.confirmMasterSaved()), { also: [cancel] });
    if (r !== undefined) await afterChange(app, r);
  } }, t('Continue'));
  saved.addEventListener('change', () => { next.disabled = !saved.checked; });
  const cancel = h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => busy(cancel, async () => {
    const ok = await confirmDialog({
      title: t('Cancel the change?'), text: t('The new key is forgotten and the old one stays in use.'),
      yes: t('Cancel the change'), no: t('Back'),
    });
    if (!ok) return;
    if (await app.run(async () => { await client.cancelMasterChange(); return true; })) {
      app.reset(client.accountState().stopped ? 'stopped' : 'chats');
    }
  }, { also: [next] }) }, t('Cancel the change'));
  return h('section', { class: 'screen vstack gap-4' },
    h('h1', null, t('Save your new key')),
    h('div', { class: 'card vstack gap-4' },
      h('p', null, t('This is your new account key. The change goes on only after you have saved it. Until then the old key stays in use.')),
      h('p', null, t('Keep it in a password manager, or save it as a file or a QR code. Whoever gets the key can read all your chats.')),
      keyPanel(v.keyText),
      h('label', { class: 'hstack gap-2' }, saved, t('I have saved my key')),
      h('div', { class: 'hstack gap-2 wrap' }, next, cancel)));
}

/** The account was closed, deleted or refused: ask for the current key, or make a new account box. */
export function stoppedScreen(app) {
  const client = app.client;
  // a new account box made from this copy (reason 'recreate'): the account
  // stays stopped until the user has saved the new key
  const change = client.masterChange();
  if (change?.reason === 'recreate' && change.phase === 'save') return app.leave('newKey');
  const st = client.accountState().stopped;
  if (!st) return app.leave(client.signedIn ? 'chats' : 'start');
  const reason = st === 'moved'
    ? t('Your account key was changed on another device.')
    : st === 'refused'
      ? t('The server no longer accepts this device.')
      : t('Your account no longer exists on the server.');

  const go = async (text) => {
    const r = await app.run(() => client.continueAccount(text));
    if (!r) return;
    if (r.ask) { // the key this device made itself
      await answerAsk(app);
      return;
    }
    if (!r.continues) {
      const ok = await confirmDialog({
        title: t('A different account'),
        text: [t('This key opens an account that does not continue yours.'), t('Signing in to it first erases all data on this device.')],
        yes: t('Erase and sign in'), danger: true,
      });
      if (!ok) return;
      await app.push?.unsubscribeAll();
      if (await app.run(() => client.continueAccount(text, { other: true }))) app.reset('chats');
      return;
    }
    toast(t('Signed in with the new key.'), 'success');
    app.reset(r.restore.length ? 'restore' : 'chats');
  };
  const enter = keyForm(t('Enter the current key'), go);

  const recreate = h('div', { class: 'card vstack gap-4' },
    h('h2', null, t('No newer key?')),
    h('p', { class: 'text-light' }, t('If nobody made a new key, for example because the account was deleted, make a new account box from this device\'s copy of your account.')),
    h('button', { type: 'button', 'data-variant': 'secondary', onclick: async () => {
      const other = await askAnotherDevice(t('If so, enter that key above: otherwise your devices end up in two separate accounts.'));
      if (other !== false) return;
      // this device was in the middle of a change: the key it made, which the user saved, goes into use
      if (client.masterChange()?.phase === 'ask') {
        const r = await app.run(() => client.answerMasterChange(false));
        if (r !== undefined) await afterChange(app, r);
        return;
      }
      let leaked = true;
      if (st !== 'moved') {
        const who = await choice({
          title: t('Did you or the server owner delete the account?'),
          text: t('Only someone with your account key can delete it. If neither you nor the server owner did, your key has leaked, and you replace your chats afterwards.'),
          options: [[false, t('No'), 'secondary'], [true, t('Yes')]],
        });
        if (who === undefined) return;
        leaked = !who;
      }
      const code = await promptDialog({
        title: t('Invite code'), label: t('An invite code that still works'), value: client.profile().invite || '',
        ok: t('Continue'),
      });
      if (!code || !code.trim()) return;
      if (!normaliseInvite(code)) {
        toast(t('The invite code was not accepted.'), 'danger');
        return;
      }
      const v = await app.run(() => client.changeMaster({ reason: 'recreate', invite: normaliseInvite(code), leaked }));
      if (v !== undefined) await afterChange(app, v);
    } }, t('Make a new account box')));

  return h('section', { class: 'screen vstack gap-4' },
    h('h1', null, t('This device stopped using your account')),
    h('div', { role: 'alert', 'data-variant': 'warning' }, reason),
    h('p', null, t('Enter the current account key to go on. Your chats on this device stay, and changes not yet stored are carried over.')),
    st === 'refused'
      ? h('button', { type: 'button', onclick: () => {
        client.retryAccount();
        app.reset('chats');
      } }, t('Try again'))
      : null,
    enter,
    recreate,
    signOutCard(app));
}

/** Entries of the previous account that the new one lacks: added back only with the user's consent. */
export function restoreScreen(app) {
  const client = app.client;
  const here = app.current; // both answers wait for the server; see App.go
  const items = client.restoreOffer();
  if (!items.length) return app.leave('chats');
  const rows = items.map((x) => ({ x, box: h('input', { type: 'checkbox' }) }));
  const add = h('button', { type: 'submit' }, t('Add selected'));
  const dismiss = () => app.run(async () => { await client.dismissRestore(); return true; });
  // busy while it runs: a second tap does not add the chats twice
  const skip = h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => busy(skip, async () => {
    if (await dismiss() && app.current === here) app.reset('chats');
  }, { also: [add] }) }, t('Skip'));
  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('Chats missing from your account'), { back: false }),
    h('p', null, t('Your account on this device listed these chats, but the account you signed in to does not. Add them only if this is your own account: someone who shares a group with you could make an account that looks like yours.')),
    h('form', { class: 'card vstack gap-2', onsubmit: (e) => {
      e.preventDefault();
      const chosen = rows.filter((r) => r.box.checked).map((r) => r.x.secret);
      busy(add, async () => {
        const done = chosen.length
          ? await app.run(async () => { await client.restoreEntries(chosen); return true; })
          : await dismiss();
        if (done && app.current === here) app.reset('chats');
      }, { also: [skip] });
    } },
    rows.map(({ x, box }) => h('label', { class: 'hstack gap-2' }, box,
      userText('span', x.title || (x.kind === 'group' ? t('Group') : t('Contact'))),
      h('span', { class: 'badge', 'data-variant': 'secondary' }, x.kind === 'group' ? t('Group') : t('Contact')))),
    h('div', { class: 'hstack gap-2 wrap mt-4' }, add, skip)));
}

/** Replace and Hide for a direct chat after a leak, each busy while it runs: one new chat, not two. */
function leakActions(app, c) {
  const client = app.client;
  const here = app.current; // a new chat waits for the server; see App.go
  const replace = h('button', { type: 'button', onclick: () => busy(replace, async () => {
    // a deleted chat's history is shown above the new one (plan 3.8)
    const res = await newChat(app, { title: c.title, replaces: c.chatId, archive: c.archive || undefined });
    if (res && app.current === here) app.go('shareKey', { chatId: res.chatId, keyText: res.keyText });
  }, { also: [hide] }) }, t('Replace'));
  const hide = h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => busy(hide, async () => {
    if (await confirmHide()) await app.run(() => client.hide(c.chatId));
  }, { also: [replace] }) }, t('Hide'));
  return [replace, hide];
}

/** After a leak: replace or hide every direct chat, recreate every group. */
export function leakScreen(app) {
  const client = app.client;
  const list = client.leakChecklist();
  if (!list) return app.leave('chats');
  app.listen('chats-changed', () => app.render());
  const badge = (state) => {
    const label = { replaced: t('replaced'), recreated: t('replaced'), hidden: t('hidden'), left: t('left'), deleted: t('deleted') }[state];
    return h('span', { class: 'badge', 'data-variant': 'secondary' }, label);
  };
  const direct = list.direct.map((c) => h('li', { class: 'hstack gap-2 wrap' },
    userText('strong', c.title || t('Contact')),
    c.deleted ? h('span', { class: 'badge', 'data-variant': 'danger' }, t('deleted')) : null,
    c.done ? badge(c.state) : leakActions(app, c)));
  const groups = list.groups.map((g) => h('li', { class: 'hstack gap-2 wrap' },
    userText('strong', g.title || t('Group')),
    g.done ? badge(g.state) : h('button', { type: 'button', onclick: () => app.go('recreate', { chatId: g.chatId, leak: true }) }, t('Recreate group'))));
  const left = [...list.direct, ...list.groups].filter((x) => !x.done).length;
  return h('section', { class: 'screen vstack gap-4' },
    app.header(list.deleted ? t('Make your chats anew') : t('Replace your chats')),
    list.deleted
      ? h('p', null, t('Your invite code was deleted, and with it the chats and groups made with it. Make each anew: the key of a new direct chat must reach the other person in person or through a trusted channel. Their history stays in Archives and is shown above the new chats.'))
      : h('p', null, t('Whoever has your old key can read these chats and write in your name. Replace each direct chat or hide it, and recreate each group. The new chats start empty; the old ones stay as history.')),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Direct chats')),
      direct.length ? h('ul', { class: 'vstack gap-2' }, direct) : h('p', { class: 'text-light' }, t('None.'))),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Groups')),
      groups.length ? h('ul', { class: 'vstack gap-2' }, groups) : h('p', { class: 'text-light' }, t('None.'))),
    left ? null : h('p', null, t('Every chat is done.')),
    h('button', { type: 'button', 'data-variant': 'secondary', onclick: async () => {
      if (left && !await confirmDialog({
        title: t('Close this list?'),
        text: list.deleted ? t('Chats you have not made anew stay only in Archives.') : t('Chats you have not replaced stay readable to whoever has your old key.'),
        yes: t('Close'),
      })) return;
      await app.run(() => client.dismissLeakChecklist());
      app.reset('chats');
    } }, t('Close this list')));
}

/** Notices for the chat list: an unfinished change, a disabled code, chats to replace or add back. */
export function accountNotices(app) {
  const client = app.client;
  const here = app.current;
  const st = client.accountState();
  const out = [];
  // each button runs its step once at a time
  const notice = (variant, text, label, fn) => out.push(h('div', { role: 'alert', 'data-variant': variant, class: 'invitation' },
    h('span', null, text),
    h('button', { type: 'button', onclick: (e) => busy(e.currentTarget, fn) }, label)));
  const mc = st.masterChange;
  if (mc) {
    if (mc.phase === 'save' || mc.phase === 'ask') {
      notice('warning', t('Changing your account key is not finished.'), t('Continue'), () => afterChange(app, mc));
    } else {
      notice('warning', t('Changing your account key is not finished. It goes on when the server can be reached.'), t('Try again'), async () => {
        const r = await app.run(() => client.retryMasterChange());
        if (r === undefined) return;
        // elsewhere now (see App.go): the list shows what is left to do
        if (app.current === here) await afterChange(app, r);
        else if (!r) toast(t('Your account key was changed.'), 'success');
      });
    }
  } else if (st.masterLeaked) {
    notice('danger', t('Someone else has your account key: a record that only the key can write was found. Change your account key.'), t('Change account key'), () => app.go('changeKey', { reason: 'leak' }));
  } else if (st.inviteRefused) {
    notice('danger', t('The server no longer accepts changes to your account: its invite code was disabled.'), t('Move the account'), async () => {
      const other = await askAnotherDevice(t('If so, this device asks for that key once the old account box is gone. Enter it then.'));
      if (other === false) app.go('changeKey', { reason: 'invite' });
    });
  }
  if (st.restore) notice('warning', t('Some chats are missing from your account.'), t('Show'), () => app.go('restore'));
  if (st.leakChecklist) {
    notice('warning', client.leakChecklist()?.deleted ? t('Some chats were deleted with your invite code. Make them anew.')
      : t('Replace your chats after the key change.'), t('Show'), () => app.go('leak'));
  }
  return out;
}
