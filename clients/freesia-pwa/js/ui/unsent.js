// What the user wrote to a chat that somebody deleted before it was sent.
// It is not in the archive of the chat, so it is shown until the user has
// closed the dialog, also after a restart.

import { t } from '../i18n.js';
import { copyText, h, isolate, userText } from './dom.js';
import { modal } from './dialogs.js';
import { doneIn, toast } from './feedback.js';

let showing = false;

/** Shows what waits to be seen, chat by chat. */
export async function showUnsent(client) {
  if (showing) return;
  showing = true;
  try {
    for (;;) {
      const next = client.signedIn ? client.unsent()[0] : null;
      if (!next) return;
      // closed by a tap beside it or by a change of the screen: shown again at the next start
      if (!await unsentDialog(next)) return;
      if (!client.signedIn) return; // signed out meanwhile
      await client.seenUnsent(next.chatId);
    }
  } finally {
    showing = false;
  }
}

function unsentDialog({ title, items }) {
  const texts = items.filter((x) => x.text !== undefined).map((x) => x.text);
  const copy = h('button', { type: 'button', onclick: async () => {
    if (await copyText(texts.join('\n\n'))) doneIn(copy, t('Copied.'));
    else toast(t('Copying failed. Select the text and copy it.'), 'danger');
  } }, t('Copy'));
  return modal((close) => h('div', { class: 'vstack gap-4' },
    h('h3', null, t('Not sent')),
    h('p', null, t('The chat "{title}" was deleted before this was sent:', { title: isolate(title) })),
    h('div', { class: 'unsent-items vstack gap-2' }, items.map((x) => (x.text !== undefined
      ? userText('p', x.text)
      : h('p', null, t('File: {name}', { name: isolate(x.name) }))))),
    h('footer', { class: 'hstack gap-2 justify-end' },
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close(true) }, t('Close')),
      texts.length ? copy : null)));
}
