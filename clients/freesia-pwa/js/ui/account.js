// Start, sign-in and the "Save key" step (plan 5.4, screens 1 and 2).

import { h, copyText, download, isIOS, standaloneApp } from './dom.js';
import { t } from '../i18n.js';
import { scanQR, showQR } from './qr.js';
import { isValidAddress, normaliseInvite, MAX_TITLE } from '../client.js';
import { confirmDialog } from './dialogs.js';
import { busy, doneIn, toast } from './feedback.js';
import { shake } from './motion.js';

/** A masked field holding a key, with Copy, Save as file and QR code. */
export function keyPanel(keyText, { fileName = 'freesia-key.json', qrWarning } = {}) {
  const field = h('input', { type: 'password', value: keyText, readonly: true, autocomplete: 'off', 'aria-label': t('Key'), class: 'mono' });
  const toggle = h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => {
    field.type = field.type === 'password' ? 'text' : 'password';
    toggle.textContent = field.type === 'password' ? t('Show') : t('Hide');
  } }, t('Show'));
  return h('div', { class: 'vstack gap-2' },
    h('div', { class: 'hstack gap-2' }, field, toggle),
    h('div', { class: 'hstack gap-2 wrap' },
      h('button', { type: 'button', onclick: async (e) => {
        const btn = e.currentTarget;
        if (await copyText(keyText)) doneIn(btn, t('Copied.'));
        else toast(t('Copying failed. Select the text and copy it.'), 'danger');
      } }, t('Copy')),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => download(new TextEncoder().encode(keyText), fileName, 'application/json') }, t('Save as file')),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => showQR({
        title: t('Key as a QR code'), text: keyText,
        warning: qrWarning || t('Whoever sees this code gets your account. Do not photograph it or show it to anyone.'),
      }) }, t('Show QR code'))));
}

/**
 * A card to enter a key: pasted, scanned or read from a file. `use(text)`
 * gets the key; the Sign in button is busy until it resolves.
 */
export function keyForm(title, use) {
  const key = h('input', { type: 'password', required: true, autocomplete: 'off', spellcheck: 'false', class: 'mono', 'aria-label': t('Key') });
  const submit = h('button', { type: 'submit' }, t('Sign in'));
  const go = (text) => busy(submit, () => use(text));
  return h('form', { class: 'card vstack gap-4', onsubmit: (e) => {
    e.preventDefault();
    if (key.value.trim()) go(key.value.trim());
  } },
  h('h2', null, title),
  h('label', null, t('Paste your key'), key),
  h('div', { class: 'hstack gap-2 wrap' },
    submit,
    h('button', { type: 'button', 'data-variant': 'secondary', onclick: async () => {
      const text = await scanQR();
      if (text) go(text.trim());
    } }, t('Scan code')),
    h('button', { type: 'button', 'data-variant': 'secondary', onclick: async () => {
      const text = await pickKeyFile();
      if (text) go(text);
    } }, t('Open file'))));
}

/** The card that signs out on this device, after the user confirms. */
export function signOutCard(app) {
  return h('div', { class: 'card vstack gap-2' },
    h('h2', null, t('Sign out on this device')),
    h('p', { class: 'text-light' }, t('Erases the key and all data on this device. The server and your other devices are not touched.')),
    h('button', { type: 'button', 'data-variant': 'danger', onclick: async () => {
      const ok = await confirmDialog({
        title: t('Sign out on this device?'),
        text: [t('To sign back in you need your saved key.'), t('Messages not yet sent will be lost.')],
        yes: t('Sign out'), danger: true,
      });
      if (!ok) return;
      await app.push?.unsubscribeAll();
      await app.run(() => app.client.signOut());
      app.drafts.clear();
      app.reset('start');
    } }, t('Sign out')));
}

/** Reads a key from a file the user picks. */
function pickKeyFile() {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: '.json,.txt,application/json,text/plain', hidden: true });
    input.addEventListener('change', async () => {
      const f = input.files[0];
      input.remove();
      if (!f || f.size > 65536) return resolve(undefined);
      resolve((await f.text()).trim());
    });
    document.body.append(input);
    input.click();
  });
}

let lastFieldId = 0;
/**
 * The error line of a field, under its label: show(text) marks the field
 * invalid, shakes it and puts the focus in it; typing in it clears the mark.
 */
function fieldError(input) {
  const el = h('p', { class: 'field-error', id: `field-error-${++lastFieldId}`, hidden: true });
  input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-describedby');
    el.hidden = true;
  });
  return {
    el,
    show(text) {
      el.textContent = text;
      el.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', el.id);
      input.focus();
      shake(input);
    },
  };
}

export function startScreen(app) {
  const server = h('input', { type: 'url', required: true, placeholder: 'wss://example.org/…', autocomplete: 'off', spellcheck: 'false', dir: 'ltr' });
  const invite = h('input', { type: 'text', required: true, autocomplete: 'off', spellcheck: 'false', dir: 'ltr', class: 'mono' });
  const name = h('input', { type: 'text', autocomplete: 'nickname', dir: 'auto', maxlength: MAX_TITLE });
  const createBtn = h('button', { type: 'submit' }, t('Create account'));
  const serverError = fieldError(server);
  const inviteError = fieldError(invite);

  const create = h('form', { class: 'card vstack gap-4', onsubmit: async (e) => {
    e.preventDefault();
    if (!isValidAddress(server.value.trim())) {
      serverError.show(t('This is not a valid server address.'));
      return;
    }
    const code = normaliseInvite(invite.value);
    if (!code) {
      inviteError.show(t('The invite code was not accepted.'));
      return;
    }
    const res = await busy(createBtn, () => app.run(() => app.client.createAccount({
      server: server.value.trim(), invite: code, name: name.value.trim() || undefined,
    })));
    if (res) app.reset('saveKey', { keyText: res.keyText });
  } },
  h('h2', null, t('Create account')),
  h('label', null, t('Server address'), server),
  serverError.el,
  h('label', null, t('Invite code'), invite),
  inviteError.el,
  h('label', null, t('Your name (optional)'), name),
  h('p', { class: 'text-light' }, t('The server owner gives you the address and the invite code.')),
  createBtn);

  const signin = keyForm(t('Sign in with key'), async (text) => {
    if (await app.run(async () => { await app.client.signIn(text); return true; })) app.reset('chats');
  });

  return h('section', { class: 'screen vstack gap-4' },
    h('header', { class: 'brand' },
      h('img', { src: 'icons/icon-192.png', alt: '', width: 64, height: 64, class: 'logo' }),
      h('h1', null, 'Freesia')),
    create,
    signin,
    installHint());
}

export function saveKeyScreen(app, { keyText }) {
  const saved = h('input', { type: 'checkbox' });
  const next = h('button', { type: 'button', disabled: true, onclick: async () => {
    await app.client.setLocal('keyUnsaved', false);
    app.reset('chats');
  } }, t('Continue'));
  saved.addEventListener('change', () => { next.disabled = !saved.checked; });
  return h('section', { class: 'screen vstack gap-4' },
    h('h1', null, t('Save your key')),
    h('div', { class: 'card vstack gap-4' },
      h('p', null, t('This key is your account. Without it you cannot sign in on another device or after clearing this browser. Nobody can restore it, not even the server owner.')),
      h('p', null, t('Keep it in a password manager, or save it as a file or a QR code. Whoever gets the key can read all your chats.')),
      keyPanel(keyText),
      h('label', { class: 'hstack gap-2' }, saved, t('I have saved my key')),
      next));
}

/** On iOS, explains Add to Home Screen (plan 5.5). */
function installHint() {
  if (!isIOS || standaloneApp()) return null;
  return h('div', { role: 'alert', 'data-variant': 'warning' },
    t('On iPhone and iPad, add Freesia to the Home Screen (Share → Add to Home Screen) and sign in there. Without it notifications do not work and Safari may erase the data after 7 days.'));
}
