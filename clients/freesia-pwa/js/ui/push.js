// The notifications switch of a chat on this device (plan 5.4, screen 4).

import { h } from './dom.js';
import { t } from '../i18n.js';
import { modal } from './dialogs.js';
import { busy, toast } from './feedback.js';

export async function pushSettings(app, chatId) {
  const push = app.push;
  // null where the browser cannot show notifications (main.js)
  if (!push) {
    return modal((close) => h('div', { class: 'vstack gap-4' },
      h('h3', null, t('Notifications')),
      h('p', null, t('This browser cannot show notifications. On iPhone and iPad, add Freesia to the Home Screen first.')),
      h('button', { type: 'button', onclick: () => close() }, t('Close'))));
  }
  const on = await push.isOn(chatId);
  const sw = h('input', { type: 'checkbox', role: 'switch', checked: on });
  const save = h('button', { type: 'submit' }, t('Save'));
  return modal((close) => h('form', { class: 'vstack gap-4', onsubmit: (e) => {
    e.preventDefault();
    busy(save, async () => {
      if (sw.checked && push.permission() !== 'granted') {
        const p = await push.enable();
        if (p !== 'granted') {
          close();
          toast(t('Notifications are blocked in the browser settings.'), 'warning');
          return;
        }
      }
      await app.run(() => push.setChat(chatId, sw.checked));
      close();
    });
  } },
  h('h3', null, t('Notifications')),
  h('label', { class: 'hstack gap-2' }, sw, t('Notify me about new messages in this chat on this device')),
  h('p', { class: 'text-light' }, t('A notification says only "New message": the text never goes through the push service.')),
  h('footer', { class: 'hstack gap-2 justify-end' },
    h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Cancel')),
    save)));
}
