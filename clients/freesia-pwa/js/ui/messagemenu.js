// What the user does with a message: the sheet with its actions (react,
// reply, quote a part, copy), the ways to open it (a button beside the
// bubble, a right click, a tap or a long press on a touch screen), and the
// button that quotes the selected part of a message.

import { copyText, h, icon, iconButton, isolate, keepFocus } from './dom.js';
import { t } from '../i18n.js';
import { announce, toast } from './feedback.js';
import { modal } from './dialogs.js';
import { groupReactions, shorten, takesAnswer, takesReaction } from './answers.js';
import { pickEmoji, quickEmoji } from './emoji.js';
import { viewOf } from './message.js';

// A press on a picture this long opens its menu (ms), unless the finger
// moves further than this (px).
const HOLD = 450;
const HOLD_MOVES = 10;

// What answers a tap itself.
const PRESSABLE = 'button, a, input, audio, [role=button], [data-view]';

/** Whether a message has an action to offer. */
const hasMenu = (feed, m) => !!m && (typeof m.text === 'string' && m.type !== 'reaction' && m.type !== 'invite' ? true : !!feed.writable() && takesReaction(m));

const tools = new WeakMap(); // the element of a message -> its buttons: {more, fill()}

/**
 * The menu button beside a bubble, and Reply under a mouse, {el, update(m), fill()},
 * each while the message takes it. A long chat has thousands of them: until
 * the mouse or the focus reaches a message (fill()) it has only the menu
 * button, without its icon, for a screen reader.
 */
export function messageTools(feed, li) {
  const more = h('button', { type: 'button', class: 'icon ghost', tabindex: -1, 'aria-label': t('Message actions'), onclick: () => messageMenu(feed, viewOf(li)) });
  const el = h('div', { class: 'msg-tools', 'aria-live': 'off' }, more);
  let reply = null;
  const update = (m) => {
    if (reply) reply.hidden = !takesAnswer(m);
    more.hidden = !hasMenu(feed, m);
  };
  const fill = () => {
    if (reply) return;
    reply = iconButton(t('Reply'), icon('arrow-bend-up-left', { flip: true }), { class: 'icon ghost', tabindex: -1, 'aria-hidden': 'true', 'data-reply': '', onclick: () => feed.answer(viewOf(li)) });
    more.append(icon('dots-three'));
    more.title = t('Message actions');
    el.prepend(reply);
    update(viewOf(li));
  };
  tools.set(li, { more, fill });
  return { el, update, fill };
}

/**
 * The menu buttons of a feed are one stop of the Tab key: the last
 * message's, or the one's that has the focus, and from there the arrow keys, Home and End go to the others.
 * look() is called when messages came or went.
 */
export function messageKeys(list) {
  let stop = null; // the button that Tab reaches
  const usable = (li) => {
    const more = tools.get(li)?.more;
    // in a chat that is read only css/app.css hides those of files
    return more && !more.hidden && getComputedStyle(more.parentNode).display !== 'none' ? more : null;
  };
  /** The nearest message with a button from `li` on, `step` the name of the way there. */
  const from = (li, step) => {
    while (li && !usable(li)) li = li[step];
    return li ?? null;
  };
  const move = (li) => {
    const more = li ? tools.get(li).more : null;
    if (more === stop) return;
    if (stop) stop.tabIndex = -1;
    stop = more;
    if (!more) return;
    more.tabIndex = 0;
    // which message it is of
    const m = viewOf(li);
    const what = m.type !== 'reaction' && typeof m.text === 'string' ? m.text : m.file?.name;
    if (what) more.setAttribute('aria-label', `${t('Message actions')}: ${isolate(shorten(what, 80))}`);
  };
  const look = () => {
    if (!stop?.isConnected || !list.contains(document.activeElement)) move(from(list.lastElementChild, 'previousElementSibling'));
  };
  const itemOf = (e) => e.target.closest?.('.msg');
  list.addEventListener('pointerover', (e) => { if (e.pointerType !== 'touch') tools.get(itemOf(e))?.fill(); }, { passive: true });
  list.addEventListener('focusin', (e) => {
    const li = itemOf(e);
    if (!tools.has(li)) return;
    tools.get(li).fill();
    if (usable(li)) move(li);
  });
  list.addEventListener('focusout', (e) => { if (!list.contains(e.relatedTarget)) queueMicrotask(look); });
  list.addEventListener('keydown', (e) => {
    const li = itemOf(e);
    if (!li || tools.get(li)?.more !== e.target || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const to = { ArrowUp: () => from(li.previousElementSibling, 'previousElementSibling'), ArrowDown: () => from(li.nextElementSibling, 'nextElementSibling'),
      Home: () => from(list.firstElementChild, 'nextElementSibling'), End: () => from(list.lastElementChild, 'previousElementSibling') }[e.key];
    if (!to) return;
    e.preventDefault();
    const next = to();
    if (!next) return;
    move(next);
    stop.focus();
  });
  return { look };
}

let opening = false; // a menu that is not on the screen yet: a second press opens no other

/**
 * The actions of message `m` as a sheet at the bottom of the screen.
 * `held`: opened by a finger that is still down; lifting it is not a tap
 * outside the sheet.
 */
export async function messageMenu(feed, m, { held = false } = {}) {
  if (opening || !hasMenu(feed, m)) return;
  const { client } = feed.app;
  const live = feed.writable();
  const answers = live && takesAnswer(m);
  const reacts = live && takesReaction(m);
  const mine = groupReactions(m.reactions).filter((g) => g.own);
  const here = feed.app.current;
  opening = true;
  const quick = reacts ? await quickEmoji(client).catch(() => []) : [];
  opening = false;
  if (feed.app.current !== here) return;
  const text = typeof m.text === 'string' && m.type !== 'reaction' ? m.text : null;
  const chosen = await modal((close, dialog) => {
    dialog.classList.add('sheet');
    if (held) {
      dialog.setAttribute('closedby', 'closerequest');
      // not the pointer events: a long press may end them with pointercancel
      // while the finger is still down
      const up = () => setTimeout(() => dialog.setAttribute('closedby', 'any'), 300);
      for (const type of ['touchend', 'touchcancel']) document.addEventListener(type, up, { once: true, capture: true });
    }
    // The keyboard opens only within the tap: the sheet goes at once, and
    // the message field takes the focus.
    const now = (fn) => () => { dialog.close(); fn(); };
    // the sheet fades out first; the user may go to another screen meanwhile
    const next = (fn) => () => close(() => (feed.app.current === here ? fn() : undefined));
    const row = (label, onclick) => h('button', { type: 'button', class: 'ghost', onclick }, label);
    return h('div', { class: 'menu' },
      h('h3', { dir: 'auto', class: 'menu-message' }, shorten(text ?? m.file?.name ?? t('Reactions'), 80)),
      reacts ? h('div', { class: 'quick-emoji', role: 'group', 'aria-label': t('Reactions') },
        quick.map((e) => {
          const own = mine.find((g) => g.key === e);
          return h('button', { type: 'button', class: 'ghost emoji', 'aria-pressed': String(!!own), onclick: () => close(() => feed.react(m, own ? own.emoji : e, !own)) }, e);
        }),
        iconButton(t('More emoji'), icon('smiley'), { class: 'icon ghost', onclick: next(async () => {
          const e = await pickEmoji(feed.app);
          if (e) feed.react(m, e, true);
        }) })) : null,
      h('div', { class: 'menu-rows' },
        answers ? row(t('Reply'), now(() => feed.answer(m))) : null,
        answers && text ? row(t('Quote a part'), next(() => quoteSheet(feed, m))) : null,
        text ? row(t('Copy'), () => close(async () => {
          if (await copyText(text)) announce(t('Copied.'));
          else toast(t('Copying failed.'), 'danger');
        })) : null),
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Close')));
  }, feed.app);
  await chosen?.();
}

/**
 * Where position `i` of a text field's value is in the text put into it:
 * a field turns every line break into "\n", also "\r\n" and "\r".
 */
export function rawOffset(text, i) {
  let at = 0;
  for (let n = 0; n < i && at < text.length; n++) at += text[at] === '\r' && text[at + 1] === '\n' ? 2 : 1;
  return at;
}

/** Shows the text of a message to select the part to quote: works with a finger, a mouse and a keyboard. */
function quoteSheet(feed, m) {
  return modal((close, dialog) => {
    const field = h('textarea', { readonly: true, dir: 'auto', rows: 6, 'aria-label': t('Quote a part'), class: 'quote-text' });
    field.value = m.text;
    const hint = h('p', { class: 'text-light', role: 'status' }, t('Select the part of the message to quote.'));
    const submit = (e) => {
      e.preventDefault();
      const part = m.text.slice(rawOffset(m.text, field.selectionStart), rawOffset(m.text, field.selectionEnd)).trim();
      if (!part) { field.focus(); announce(hint.textContent); return; }
      dialog.close();
      feed.answer(m, part);
    };
    return h('form', { class: 'vstack gap-4', onsubmit: submit },
      h('h3', null, t('Quote a part')), hint, field,
      h('footer', { class: 'hstack gap-2 justify-end' },
        h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Cancel')),
        h('button', { type: 'submit' }, t('Quote'))));
  }, feed.app);
}

/** The text of a message in `range`, without what stands beside it: its time and state. */
function selectedPart(range) {
  const part = range.cloneContents();
  for (const el of part.querySelectorAll('.meta')) el.remove();
  return part.textContent.trim();
}

const textIn = (li) => li?.querySelector(':scope > .text');

/**
 * The one message whose text the selection `range` holds: {li, range}, the
 * range within its text, or null. A triple click or a drag past the end of a
 * line ends at the start of what comes next, with nothing of it selected.
 */
function oneText(list, range) {
  const start = range.startContainer;
  const li = (start.nodeType === 1 ? start : start.parentElement)?.closest('.msg');
  const text = textIn(li);
  if (!text || !list.contains(li)) return null;
  const inside = document.createRange();
  inside.selectNodeContents(text);
  if (inside.compareBoundaryPoints(Range.START_TO_START, range) < 0) inside.setStart(range.startContainer, range.startOffset);
  if (inside.compareBoundaryPoints(Range.END_TO_END, range) > 0) {
    inside.setEnd(range.endContainer, range.endOffset);
    return { li, range: inside };
  }
  let next = li.nextElementSibling;
  while (next && !textIn(next)) next = next.nextElementSibling;
  if (next) {
    const rest = document.createRange();
    rest.selectNodeContents(textIn(next));
    // from the start of the next text to the end of the selection
    if (rest.compareBoundaryPoints(Range.END_TO_START, range) < 0) {
      if (!next.contains(range.endContainer)) return null;
      rest.setEnd(range.endContainer, range.endOffset);
      if (selectedPart(rest)) return null;
    }
  }
  return { li, range: inside };
}

const anySelection = () => !!window.getSelection()?.toString();

/** Opens the menu of a message of `list` on a right click, a tap, or a long press on a picture. */
export function messageGestures(app, list, feed) {
  let touch = false;
  let selected = false; // something was selected when the press began: a tap only ends that
  let hold = null;
  let swallow = false;
  const itemOf = (e) => e.target.closest?.('.msg');
  const endHold = () => { clearTimeout(hold?.timer); hold = null; };
  const open = (li, opts) => {
    const m = viewOf(li);
    if (!hasMenu(feed, m)) return false;
    messageMenu(feed, m, opts);
    return true;
  };
  list.addEventListener('pointerdown', (e) => {
    touch = e.pointerType === 'touch';
    selected = anySelection();
    swallow = false;
    endHold();
    const li = touch && e.isPrimary && e.target.closest?.('.media-frame') && !e.target.closest('.tile') ? itemOf(e) : null;
    if (!li) return;
    hold = { x: e.clientX, y: e.clientY, timer: setTimeout(() => { hold = null; swallow = open(li, { held: true }); }, HOLD) };
  }, { passive: true });
  list.addEventListener('pointermove', (e) => {
    if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > HOLD_MOVES) endHold();
  }, { passive: true });
  for (const type of ['pointerup', 'pointercancel']) list.addEventListener(type, endHold, { passive: true });
  app.onLeave(endHold);
  list.addEventListener('click', (e) => {
    // the finger that opened the menu lets go of the picture
    if (swallow) { swallow = false; e.preventDefault(); e.stopPropagation(); return; }
    if (!touch || selected || anySelection() || e.target.closest(PRESSABLE)) return;
    const li = itemOf(e);
    if (li) open(li);
  }, true);
  list.addEventListener('contextmenu', (e) => {
    const li = itemOf(e);
    if (!li) return;
    // a finger held on a picture: Android says so too, once the timer did
    if (touch) { if (e.target.closest('.media-frame')) e.preventDefault(); return; }
    // the browser's own menu for selected text, a link or a player
    if (anySelection() || e.target.closest('a, audio')) return;
    if (open(li)) e.preventDefault();
  });
}

/**
 * The button "Quote", over the message field while a part of one message
 * is selected: {el}.
 */
export function quoteButton(app, list, feed) {
  let picked = null; // {m, part}
  let pressed = false;
  const el = h('button', { type: 'button', class: 'quote-pick', hidden: true, onpointerdown: (e) => { pressed = true; keepFocus(e); }, onmousedown: keepFocus,
    onclick: () => {
      const p = picked;
      pressed = false;
      window.getSelection()?.removeAllRanges();
      look();
      if (p) feed.answer(p.m, p.part);
    } }, icon('arrow-bend-up-left', { flip: true }), t('Quote'));
  const look = () => {
    // on a phone the press on the button takes the selection away first
    if (pressed) return;
    picked = null;
    const sel = window.getSelection();
    if (feed.writable() && sel?.rangeCount && !sel.isCollapsed) {
      const one = oneText(list, sel.getRangeAt(0));
      const m = one ? viewOf(one.li) : null;
      const part = m && takesAnswer(m) && typeof m.text === 'string' ? selectedPart(one.range) : '';
      if (part && m.text.includes(part)) picked = { m, part };
    }
    el.hidden = !picked;
  };
  app.on(document, 'selectionchange', look);
  app.on(document, 'pointerup', () => { if (pressed) setTimeout(() => { pressed = false; look(); }); });
  return el;
}

