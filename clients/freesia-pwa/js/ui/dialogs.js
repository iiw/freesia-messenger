// Dialogs: a modal of any content, a yes-or-no question and one line of
// text to type (plan 5.4).

import { t } from '../i18n.js';
import { append, coarsePointer, h } from './dom.js';
import { MOTION, prefersLessMotion } from './motion.js';

// Whether a mouse button or a finger is down. Not the pointer events: a long
// press may end them with pointercancel while the finger is still down. A key
// ends it too: the browser's own menu keeps the mouseup to itself.
let down = false;
// (Node reads this module without a page in tests of pure functions.)
const on = (types, fn) => types.forEach((type) => globalThis.document?.addEventListener(type, fn, { capture: true, passive: true }));
on(['mousedown', 'touchstart'], () => { down = true; });
on(['mouseup', 'touchend', 'touchcancel', 'keydown'], () => { down = false; });

/**
 * Lets a press outside close `dialog`. One opened by a press that is still
 * down (a right click on macOS, a long press) waits for its end, which would
 * count as a press outside.
 */
function closeFromOutside(dialog) {
  if (!down) { dialog.setAttribute('closedby', 'any'); return; }
  dialog.setAttribute('closedby', 'closerequest');
  const types = ['mouseup', 'touchend', 'touchcancel'];
  const up = () => {
    for (const type of types) document.removeEventListener(type, up, true);
    setTimeout(() => dialog.setAttribute('closedby', 'any'), 300);
  };
  for (const type of types) document.addEventListener(type, up, true);
}

/**
 * Opens a modal dialog built by `build(close, dialog)`; resolves with its
 * result once it is gone. The dialog's "close" event fires however it
 * closes. close(), Escape and a tap outside let it fade (a sheet slides
 * down) first, at once when the user asked for less motion. With `app` the
 * dialog belongs to the screen it is opened over, and closes when that goes.
 */
export function modal(build, app = null) {
  return new Promise((resolve) => {
    const dialog = h('dialog');
    closeFromOutside(dialog);
    let result;
    let closing = false;
    const close = (value) => {
      if (closing) return;
      closing = true;
      result = value;
      const ms = prefersLessMotion() ? 0 : dialog.classList.contains('sheet') ? MOTION.d2 : MOTION.d1;
      if (!ms || !dialog.open) {
        if (dialog.open) dialog.close();
        return;
      }
      dialog.classList.add('closing');
      setTimeout(() => { if (dialog.open) dialog.close(); }, ms);
    };
    // Escape or a tap outside: the same way out. A browser may not let the
    // page cancel it (a second Escape without a tap in between): it closes
    // at once then.
    dialog.addEventListener('cancel', (e) => {
      if (!e.cancelable) { closing = true; return; }
      e.preventDefault();
      close(undefined);
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    });
    append(dialog, [build(close, dialog)]);
    document.body.append(dialog);
    dialog.showModal();
    // The browser gives the focus to the first button, and iOS draws its ring
    // there also after a tap: the first emoji of a menu looked chosen.
    if (dialog.classList.contains('sheet') && coarsePointer()) {
      dialog.tabIndex = -1;
      dialog.focus({ preventScroll: true });
    }
    app?.onLeave(() => { if (dialog.open) dialog.close(); });
  });
}

/** A yes/no question; resolves true on yes. `no` is Cancel unless given. */
export function confirmDialog({ title, text, yes, no = t('Cancel'), danger }) {
  return modal((close) => h('form', { method: 'dialog', class: 'vstack gap-4', onsubmit: (e) => { e.preventDefault(); close(true); } },
    h('h3', null, title),
    text ? (Array.isArray(text) ? text.map((p) => h('p', null, p)) : h('p', null, text)) : null,
    h('footer', { class: 'hstack gap-2 justify-end' },
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close(false) }, no),
      h('button', { type: 'submit', 'data-variant': danger ? 'danger' : undefined }, yes))));
}

/** Asks for one line of text; resolves with it, or undefined (Cancel, or `cancel`). */
export function promptDialog({ title, label, value = '', ok, cancel = t('Cancel'), required = true, maxlength }) {
  return modal((close) => {
    const input = h('input', { type: 'text', value, required, maxlength, autocomplete: 'off', dir: 'auto' });
    return h('form', { class: 'vstack gap-4', onsubmit: (e) => { e.preventDefault(); close(input.value); } },
      h('h3', null, title),
      h('label', null, label, input),
      h('footer', { class: 'hstack gap-2 justify-end' },
        h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close(undefined) }, cancel),
        h('button', { type: 'submit' }, ok)));
  });
}
