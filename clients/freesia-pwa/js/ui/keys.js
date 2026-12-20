// The keyboard on a computer: arrow keys in lists, typing that goes to a
// search field, Escape that goes back, and Enter in a search field on a
// phone. Installed once, or per screen and removed when it is left.

import { finePointer, coarsePointer, dialogOpen, composing } from './dom.js';

/**
 * The arrow keys move between the rows of a list of chats or contacts, of
 * search results or of a menu (Home and End to its ends), as in a desktop
 * messenger; Arrow Down in a search field goes to the first row shown
 * under it, Arrow Up on the first row back to the field. Tab still goes
 * through every row. Installed once for the page.
 */
export function listArrows() {
  const shown = (els) => [...els].filter((r) => r.offsetParent);
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || composing(e)) return;
    // inside a dialog the screen's search field under it is out of reach
    const screen = e.target.closest?.('dialog') ? null : e.target.closest?.('.screen');
    const field = screen?.querySelector('input[type=search]:not([hidden])');
    if (e.target === field) {
      if (e.key !== 'ArrowDown') return;
      const first = shown(screen.querySelectorAll('.chat-list .chat-item, .search-hit'))[0];
      if (!first) return;
      e.preventDefault();
      first.focus();
      return;
    }
    const row = e.target.closest?.('.chat-list .chat-item, .search-hit, .menu-rows > button');
    if (!row) return;
    const rows = shown(row.matches('.chat-item') ? row.closest('.chat-list').querySelectorAll('.chat-item')
      : row.matches('.search-hit') ? row.parentElement.querySelectorAll(':scope > .search-hit')
      : row.parentElement.querySelectorAll(':scope > button'));
    const i = rows.indexOf(row);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (to === undefined) return;
    if (to === -1 && field) {
      e.preventDefault();
      field.focus();
      return;
    }
    if (!rows[to]) return;
    e.preventDefault();
    rows[to].focus();
  });
}

/**
 * Enter in a search field on a phone (a coarse pointer) hides the keyboard,
 * so the results under the field can be seen: the field searches as the
 * user types, so Enter has nothing else to do. Installed once.
 */
export function enterHidesKeyboard() {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || composing(e)) return;
    if (!e.target.matches?.('input[type=search]') || !coarsePointer()) return;
    e.preventDefault();
    e.target.blur();
  });
}

/**
 * On a computer (a fine pointer), a letter typed while nothing or a row of
 * the list has the focus goes to the screen's search field, as typing in
 * an open chat goes to its message field. Removed when the screen is left.
 */
export function typeToSearch(app, input) {
  const fn = (e) => {
    if (!finePointer() || e.defaultPrevented || composing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length !== 1 || e.key === ' ' || input.hidden || !input.isConnected) return;
    if (dialogOpen()) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body && !focused.matches?.('.chat-item')) return;
    // the browser delivers the letter to the field that has the focus now
    input.focus({ preventScroll: true });
  };
  app.on(document, 'keydown', fn);
}

/**
 * Escape goes back from any screen that has a Back button, unless a
 * dialog is open or a field of the screen holds typed text (Escape
 * clears a search field first). The only handler that goes back on
 * Escape. Any hardware keyboard, a tablet's too: a phone's on-screen
 * keyboard has no Escape. Listens on window, after the screens' own
 * handlers on document, so a screen that used Escape itself (ending the
 * search in a chat) is not left as well. Installed once.
 */
export function escapeGoesBack(app) {
  window.addEventListener('keydown', (e) => {
    // a held key repeats: one Escape, one screen
    if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || composing(e)) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (dialogOpen()) return;
    // only where the screen shows a Back button (not on a screen that
    // must be finished, such as restoring missing chats)
    const screen = app.root.querySelector(':scope > .screen:last-child') || app.root;
    if (!screen.querySelector('header .back')) return;
    // typed text anywhere on the screen (a message not sent, a pasted
    // key) is not thrown away by a stray Escape
    if (hasTypedText(screen)) return;
    e.preventDefault();
    app.back();
  });
}

/**
 * Whether a text field on the screen holds text the user typed and has
 * not used: different from what the field came with (a name filled in
 * from the account does not count; checkboxes do not count). A message
 * left over in a chat that became read-only counts too (composer.js).
 */
function hasTypedText(root) {
  if ([...root.querySelectorAll('.unsent')].some((p) => p.textContent)) return true;
  return [...root.querySelectorAll('textarea, input')].some((f) => {
    if (f.matches('input') && !/^(text|search|url|email|tel|number|password)$/.test(f.type)) return false;
    return !!f.value.trim() && f.value !== f.defaultValue;
  });
}
