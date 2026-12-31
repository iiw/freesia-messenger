// The composer at the bottom of a chat: the message field, the message
// being answered over it, files to send (picked, pasted or dropped) and the
// keys of a computer.

import { h, icon, isIOS, keepFocus, finePointer, coarsePointer, dialogOpen, composing, iconButton, isReadOnly } from './dom.js';
import { t, formatSize } from '../i18n.js';
import { confirmDialog } from './dialogs.js';
import { toast } from './feedback.js';
import { prefersLessMotion, shake } from './motion.js';
import { makeThumb } from './media.js';
import { answerCard } from './answers.js';

/** Why nobody can write in a read-only chat. */
function readOnlyNote(chat) {
  if (chat.deleted) return t('This chat was deleted on the server. Its history stays on this device.');
  if (chat.left) return chat.kind === 'direct' ? t('This chat is hidden. Add its key again to bring it back.') : t('You left this group.');
  return t('This chat was replaced by a new one.');
}

/**
 * The input field with the Attach and Send buttons, or a note when the
 * chat is read-only. Returns {el, field, update}: `update(chat)` follows a
 * chat that becomes read-only, or writable again, while it is open (the
 * other person deleted it, another of the user's devices left it). The
 * element and the field stay the same ones; a text not sent yet is shown
 * under the note, to copy it, and is back in the field with the field.
 * `answer({id, fragment, original, thumb})`: the next text sent answers
 * this message; `feed` draws its card.
 */
export function composer(app, chat, afterSend, feed) {
  const client = app.client;
  const chatId = chat.id;
  const text = h('textarea', { rows: 1, placeholder: t('Message'), 'aria-label': t('Message'), dir: 'auto', enterkeyhint: 'send', autocomplete: 'off' });
  // the draft left in this chat (not its defaultValue: it counts as typed)
  text.value = app.drafts.get(chatId) ?? '';
  const keepDraft = () => {
    if (text.value) app.drafts.set(chatId, text.value);
    else app.drafts.delete(chatId);
  };
  // The message being answered, kept as the draft is, until the text is
  // sent or the user closes it. Files are sent as they are, without it.
  const answering = h('div', { class: 'answering', role: 'group', 'aria-label': t('Reply'), hidden: true });
  const showAnswer = () => {
    const a = app.answers?.get(chatId);
    answering.hidden = !a;
    answering.replaceChildren(...(a ? [answerCard(feed, a), iconButton(t('Cancel'), icon('x'), { class: 'icon ghost', onpointerdown: keepFocus, onmousedown: keepFocus, onclick: () => setAnswer(null) })] : []));
  };
  const setAnswer = (a) => {
    if (a) app.answers.set(chatId, a);
    else app.answers?.delete(chatId);
    showAnswer();
  };
  // Escape ends the answer before it could leave the chat (keys.js)
  app.on(document, 'keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || answering.hidden || !answering.isConnected || composing(e) || dialogOpen()) return;
    e.preventDefault();
    setAnswer(null);
  });
  const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
  const sendFiles = async (files) => {
    for (const f of files) {
      const thumb = await makeThumb(f);
      await app.run(() => client.sendFile(chatId, { data: f, name: f.name, mime: f.type, thumb }));
    }
    afterSend();
  };
  fileInput.addEventListener('change', () => {
    const files = [...fileInput.files];
    fileInput.value = '';
    sendFiles(files);
  });
  // Files pasted or dropped on the chat (on a computer): asked first, since
  // a paste or a drop is easy to make by mistake, unlike a pick.
  let asking = false;
  const offerFiles = async (files) => {
    if (!files.length || asking) return;
    asking = true;
    try {
      const yes = await confirmDialog({
        title: files.length === 1 ? t('Send this file?') : t('Send these files?'),
        text: files.map((f) => `${f.name} (${formatSize(f.size)})`),
        yes: t('Send'),
      });
      asking = false;
      text.focus({ preventScroll: true });
      if (yes) await sendFiles(files);
    } finally {
      asking = false;
    }
  };
  // Send is never disabled (a disabled button gets no mousedown, which
  // keeps the focus in the field on iOS): it only looks dimmed while the
  // field is empty, and then does nothing.
  const sendBtn = iconButton(t('Send'), icon('paper-plane-right', { flip: true }), { type: 'submit', class: 'icon send empty', onpointerdown: keepFocus, onmousedown: keepFocus });
  const fit = () => {
    text.style.height = 'auto';
    // scrollHeight leaves out the border; the field is sized border-box.
    text.style.height = `${Math.min(text.scrollHeight + text.offsetHeight - text.clientHeight, 200)}px`;
    sendBtn.classList.toggle('empty', !text.value.trim());
  };
  const send = async () => {
    // blank lines and spaces at the ends are a slip of the keyboard (a
    // Return before tapping Send), not part of the message
    const v = text.value.replace(/^(?:[^\S\n]*\n)+/u, '').trimEnd();
    if (!v.trim()) return;
    text.value = '';
    keepDraft();
    text.style.height = '';
    sendBtn.classList.add('empty');
    const to = app.answers?.get(chatId);
    if (to) setAnswer(null);
    const id = await app.run(() => (to ? client.answer(chatId, to.id, v, { fragment: to.fragment }) : client.send(chatId, v)));
    if (id === undefined) {
      // not queued: the text comes back, unless the user typed again
      if (!text.value) {
        if (to) setAnswer(to);
        text.value = v;
        keepDraft();
        fit();
        showUnsent();
      }
      shake(text);
      return;
    }
    afterSend();
  };
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !composing(e) && !coarsePointer()) {
      e.preventDefault();
      send();
    }
  });
  text.addEventListener('input', () => { fit(); keepDraft(); });
  const note = h('span', { role: 'status' });
  const unsent = h('p', { class: 'unsent', dir: 'auto' });
  const showUnsent = () => {
    unsent.textContent = text.value.trim();
    unsent.hidden = !unsent.textContent;
  };
  const parts = [
    answering,
    h('button', { type: 'button', class: 'icon ghost attach', title: t('Attach a file'), 'aria-label': t('Attach a file'), onpointerdown: keepFocus, onmousedown: keepFocus, onclick: () => {
      if (isIOS) toast(t('To send a photo or video unchanged, pick it in Files, or choose Options → Format → Current in the photo picker.'));
      fileInput.click();
    } }, icon('paperclip')),
    text,
    fileInput,
    sendBtn,
  ];
  const el = h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); if (text.isConnected) send(); } }, parts);
  const update = (now) => {
    const closed = isReadOnly(now);
    if (closed) note.textContent = readOnlyNote(now);
    if (closed === el.classList.contains('closed')) return;
    if (closed) {
      text.blur(); // the keyboard goes down before the field does
      showUnsent();
      for (const p of parts) p.remove();
      el.prepend(note, unsent);
    } else {
      note.remove();
      unsent.remove();
      el.prepend(...parts);
    }
    el.classList.toggle('closed', closed);
    if (!closed) fit();
  };
  showAnswer();
  update(chat);
  // a draft takes its height once the field is on the page
  if (text.value) app.shown(() => { if (text.isConnected) fit(); });
  desktopKeys(app, el, text, offerFiles);
  return {
    el, field: text, update,
    answer(a) {
      setAnswer(a);
      text.focus({ preventScroll: true });
    },
  };
}

/** Files in a paste or a drop: only plain files, not folders or text. */
function filesOf(data) {
  if (!data) return [];
  const items = [...(data.items || [])];
  if (items.length && items.some((i) => i.kind === 'file')) {
    return items.filter((i) => i.kind === 'file' && !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter(Boolean);
  }
  return [...(data.files || [])];
}

/**
 * What a computer's keyboard and mouse add to an open chat: a pasted
 * picture or file and files dropped on the screen are offered for sending
 * (a paste that also carries text, such as from a document, stays a text
 * paste; this works on phones and tablets too). With a fine pointer only:
 * the field takes the focus on opening, typing while nothing has the focus
 * types into the field, Page Up and Page Down scroll the feed. (Escape is
 * escapeGoesBack() in keys.js: it stays while the field holds a draft.)
 */
function desktopKeys(app, el, text, offerFiles) {
  const fine = finePointer();
  // not while a dialog is open, nor while the chat is read-only
  const free = () => !dialogOpen() && text.isConnected;
  app.on(document, 'paste', (e) => {
    if (!free()) return;
    const inField = e.target === text || !e.target.closest?.('input, textarea, [contenteditable]');
    if (!inField || e.clipboardData?.types?.includes('text/plain')) return;
    const files = filesOf(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    offerFiles(files);
  });
  const screen = () => el.closest('.screen');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  const dropping = (on) => {
    const el = screen();
    if (!el) return;
    el.dataset.drop = t('Drop files here to send them');
    el.classList.toggle('dropping', on);
  };
  app.on(document, 'dragenter', (e) => {
    if (!hasFiles(e) || !free()) return;
    depth++;
    dropping(true);
  });
  app.on(document, 'dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) dropping(false);
  });
  app.on(document, 'dragover', (e) => {
    if (!hasFiles(e) || !free()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  app.on(document, 'drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    dropping(false);
    if (free()) offerFiles(filesOf(e.dataTransfer));
  });
  if (!fine) return;
  // The field takes the focus when the chat opens, as in messengers on a
  // computer; not on a phone, where that would open the keyboard.
  app.shown(() => { if (free()) text.focus({ preventScroll: true }); });
  app.on(document, 'keydown', (e) => {
    if (!free() || e.defaultPrevented || composing(e)) return;
    const focused = document.activeElement;
    const idle = !focused || focused === document.body || focused.closest?.('.feed');
    // Page Up and Page Down scroll the feed also from the field
    if ((e.key === 'PageUp' || e.key === 'PageDown') && (idle || focused === text) && !e.shiftKey) {
      const sc = text.closest('.screen')?.querySelector('.chat-scroll');
      if (sc) {
        e.preventDefault();
        sc.scrollBy({ top: (e.key === 'PageUp' ? -1 : 1) * sc.clientHeight * 0.85, behavior: prefersLessMotion() ? 'auto' : 'smooth' });
      }
      return;
    }
    // a letter typed with nothing focused goes to the field (the browser
    // delivers it to the element that has the focus after this handler)
    // (Space on a focused picture or video opens it instead)
    const typed = e.key.length === 1 && !(e.key === ' ' && focused !== document.body);
    if (idle && typed && !e.ctrlKey && !e.metaKey && !e.altKey && !window.getSelection()?.toString()) {
      text.focus({ preventScroll: true });
    }
  });
}
