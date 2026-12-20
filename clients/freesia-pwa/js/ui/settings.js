// Settings (plan 5.4, screen 7): name, server, language, key export,
// notifications, storage (automatic downloads, deleting downloaded
// files), app update and sign-out
// on this device.

import { h, userText } from './dom.js';
import { describeError } from './app.js';
import { t, LANGUAGES, language, formatSize } from '../i18n.js';
import { keyPanel, signOutCard } from './account.js';
import { confirmDialog, promptDialog } from './dialogs.js';
import { busy, doneIn, toast } from './feedback.js';
import { MAX_TITLE } from '../client.js';
import { importHistory } from './archives.js';
import { PROTOCOL_VERSION } from '../wire.js';

// The client's version: a whole number, raised with every release (the
// first in main is 1). Not VERSION in sw.js, which only names the cache.
export const CLIENT_VERSION = 1;

export function settingsScreen(app) {
  const client = app.client;
  const here = app.current;
  const profile = client.profile();
  // A blob change resolves with {ok} or {err}. "Saved." shows on the
  // button that saved (`button`), or as a toast.
  const saved = (r, button) => {
    if (r === undefined) return false;
    if (r && r.err) {
      toast(describeError({ code: r.err }), r.err === 'queued' ? 'warning' : 'danger');
      return false;
    }
    if (button) doneIn(button, t('Saved.'));
    else toast(t('Saved.'), 'success');
    return true;
  };

  const name = h('input', { type: 'text', value: profile.name || '', dir: 'auto', maxlength: MAX_TITLE });
  const saveName = h('button', { type: 'submit' }, t('Save'));
  const nameForm = h('form', { class: 'card vstack gap-2', onsubmit: async (e) => {
    e.preventDefault();
    await busy(saveName, async () => saved(await app.run(() => client.setName(name.value.trim())), saveName));
  } },
  h('h2', null, t('Your name')),
  h('p', { class: 'text-light' }, t('The members of your groups see this name, and so do new contacts. The contacts you already have keep the name they gave you.')),
  name,
  saveName);

  const lang = h('select', { 'aria-label': t('Language') },
    LANGUAGES.map(([code, label]) => h('option', { value: code, selected: code === language() }, label)));
  lang.addEventListener('change', () => app.setLanguage(lang.value));

  const keyBox = h('div', { class: 'vstack gap-2' });
  const showKey = h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => {
    keyBox.replaceChildren(keyPanel(client.accountKeyText()));
    showKey.hidden = true;
  } }, t('Export key'));

  const usage = h('span', { class: 'text-light' });
  // best effort: without an estimate the line stays empty
  const showUsage = () => app.fileStore?.usage?.().then((n) => { usage.textContent = t('Downloaded files take {size} on this device.', { size: formatSize(n) }); }).catch(() => {});
  showUsage();
  const freeAll = h('button', { type: 'button', 'data-variant': 'secondary', onclick: async () => {
    if (!await confirmDialog({
      title: t('Delete downloaded files?'),
      text: t('The files of every chat are removed from this device. They stay on the server, and you can download them again in a chat. Files of archives are kept.'),
      yes: t('Delete'),
    })) return;
    await busy(freeAll, async () => {
      const kept = await app.run(() => client.freeAllFileSpace());
      if (kept !== undefined) {
        toast(kept ? t('Files that are no longer on the server stayed on this device. The others were removed.') : t('Downloaded files were removed from this device.'));
      }
      showUsage();
    });
  } }, t('Delete downloaded files'));

  // automatic downloads: on unless turned off (plan 5.8)
  const autoSwitch = h('input', { type: 'checkbox', role: 'switch', checked: true });
  app.autoDownload.on().then((on) => { autoSwitch.checked = on; }).catch(() => {});
  // the switch goes back if the setting could not be saved
  autoSwitch.addEventListener('change', async () => {
    const on = autoSwitch.checked;
    const ok = await app.run(async () => { await app.autoDownload.set(on); return true; });
    if (!ok && autoSwitch.checked === on) autoSwitch.checked = !on;
  });

  const pushState = h('div', { class: 'vstack gap-2' });
  const renderPush = () => {
    pushState.replaceChildren();
    if (!app.push) {
      pushState.append(h('p', { class: 'text-light' }, t('This browser cannot show notifications. On iPhone and iPad, add Freesia to the Home Screen first.')));
    } else if (!client.pushOffered(client.profile().server)) {
      // the server said `hi` without `vapid` (plan 4.5)
      pushState.append(h('p', { class: 'text-light' }, t('Your server does not send notifications.')));
    } else if (Notification.permission === 'granted') {
      pushState.append(h('p', { class: 'text-light' }, t('Notifications are on. Turn them off for a chat in its menu.')));
    } else if (Notification.permission === 'denied') {
      pushState.append(h('p', { class: 'text-light' }, t('Notifications are blocked in the browser settings.')));
    } else {
      pushState.append(h('button', { type: 'button', onclick: (e) => busy(e.currentTarget, async () => { await app.push?.enable(); renderPush(); }) }, t('Turn on notifications')));
    }
  };
  renderPush();

  const update = h('div', { class: 'vstack gap-2' });
  const renderUpdate = () => {
    update.replaceChildren();
    if (app.updateReady()) {
      update.append(h('p', null, t('A new version is ready.')), h('button', { type: 'button', onclick: () => app.applyUpdate() }, t('Update')));
    } else {
      // busy while the new version downloads: up to 30 s
      update.append(h('button', { type: 'button', 'data-variant': 'secondary', onclick: (e) => busy(e.currentTarget, async () => {
        const found = await app.checkUpdate();
        if (found === 'latest') toast(t('This is the latest version.'));
        else if (found === 'failed') toast(t('The update could not be installed. Try again later.'), 'warning');
        renderUpdate();
      }) }, t('Check for update')));
    }
  };
  renderUpdate();

  return h('section', { class: 'screen vstack gap-4' },
    app.header(t('Settings')),
    nameForm,
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Server')),
      userText('p', hostOf(profile.server), { class: 'mono' }),
      profile.invite ? h('p', { class: 'text-light' }, t('Invite code: {code}', { code: profile.invite })) : null,
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: async () => {
        const v = await promptDialog({ title: t('Invite code'), label: t('New invite code from the server owner'), ok: t('Save') });
        if (!v || !v.trim()) return;
        const r = await app.run(() => client.setInvite(v.trim()));
        if (r && r.err === 'invite') {
          // the account box's own code is disabled: the account moves to a new box with the new code
          const move = await confirmDialog({
            title: t('Move the account?'),
            text: [t('The server no longer accepts changes to your account: its invite code was disabled.'), t('Move the account to a new account box with the new code. You get a new account key.')],
            yes: t('Move the account'),
          });
          if (move) app.go('changeKey', { reason: 'invite', invite: v.trim() });
          return;
        }
        saved(r);
      } }, t('Change invite code'))),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Language')),
      lang),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Chat history')),
      h('p', { class: 'text-light' }, t('Export a chat from its menu. An imported history opens as an archive: read only, on this device only.')),
      h('div', { class: 'hstack gap-2 wrap' },
        h('button', { type: 'button', 'data-variant': 'secondary', onclick: async () => {
          const a = await importHistory(app);
          if (a && app.current === here) app.go('archive', { id: a.id }); // see App.go
        } }, t('Import history')),
        h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => app.go('archives') }, t('Archives')))),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Notifications')),
      pushState),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Account key')),
      h('p', { class: 'text-light' }, t('The key signs you in on another device. Whoever gets it can read all your chats.')),
      showKey,
      keyBox,
      h('p', { class: 'text-light' }, t('If the key may have leaked, change it. Your other devices then ask for the new key.')),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => app.go('changeKey', { reason: 'leak' }) }, t('Change account key'))),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('Storage')),
      h('label', { class: 'hstack gap-2' }, autoSwitch, t('Download files automatically')),
      h('p', { class: 'text-light' }, t('While the app is open, every file of every chat is downloaded to this device, except files whose space you freed.')),
      usage,
      freeAll),
    h('div', { class: 'card vstack gap-2' },
      h('h2', null, t('App version')),
      h('dl', { class: 'versions' },
        h('div', null, h('dt', null, t('App')), h('dd', null, String(CLIENT_VERSION))),
        h('div', null, h('dt', null, t('Protocol')), h('dd', null, String(PROTOCOL_VERSION)))),
      update),
    signOutCard(app));
}

/** The host of a server address: the secret path is never shown. */
function hostOf(server) {
  try {
    return new URL(server).host;
  } catch {
    return '';
  }
}
