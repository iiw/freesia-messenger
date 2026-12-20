// Search fields and their results: a field that searches as the user
// types, a late answer dropped once a newer search started or the screen
// was left, a row for a message found, and results shown a page at a
// time.

import { h, userText } from './dom.js';
import { formatTime } from '../i18n.js';
import { typeToSearch } from './keys.js';

/** A search field labelled `label`; on a computer typing on the screen goes to it. */
export function searchInput(app, label) {
  const input = h('input', { type: 'search', enterkeyhint: 'search', placeholder: label, 'aria-label': label, dir: 'auto', autocomplete: 'off' });
  typeToSearch(app, input);
  return input;
}

/**
 * Calls `fn(q, current)` `ms` after the user stops typing in `input` (at
 * once when the field is emptied), with the trimmed text. `current()` is
 * false once a newer search started or the screen was left: an answer
 * that comes late is dropped. Returns {now(), cancel()}: search at once,
 * or drop what is pending.
 */
export function onSearch(app, input, fn, ms) {
  let timer = null;
  let n = 0;
  const run = () => {
    clearTimeout(timer);
    const mine = ++n;
    return fn(input.value.trim(), () => mine === n);
  };
  const cancel = () => { clearTimeout(timer); n++; };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, input.value.trim() ? ms : 0);
  });
  app.onLeave(cancel);
  return { now: run, cancel };
}

/**
 * Appends the rows of `page` ({total, messages} from client.search) to
 * `container`, made by `row(m)`. While more were found, the next page,
 * `find(last message)`, is appended once the end of the list comes near
 * the screen, or `root` when the list scrolls in a box of its own;
 * `current()` false (a newer search, the screen left) stops it.
 */
export function showPages(container, page, find, row, current, root = null) {
  let shown = 0;
  const add = (p) => {
    for (const m of p.messages) container.append(row(m));
    shown += p.messages.length;
    const last = p.messages.at(-1);
    if (!last || shown >= p.total || typeof IntersectionObserver !== 'function') return;
    const end = h('div', { class: 'search-end', 'aria-hidden': 'true' });
    container.append(end);
    const seen = new IntersectionObserver(async (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      const next = current() ? await find(last) : null;
      end.remove();
      if (next && current()) add(next);
    }, { root, rootMargin: '0px 0px 600px 0px' });
    seen.observe(end);
  };
  add(page);
}

/** The view transition name a tapped search result and the message it found share (css/app.css). */
export const FOUND_NAME = 'found';

/** A message found: its text or file name and time, with the chat's `title` above it if given. */
export function searchHit(m, onclick, title) {
  // the row flies to the message as the chat comes in (js/ui/feed.js);
  // one row only, or the browser skips the transition (a second row
  // tapped while the chat is being prepared)
  const go = (e) => {
    for (const el of document.querySelectorAll('.search-hit')) el.style.viewTransitionName = '';
    e.currentTarget.style.viewTransitionName = FOUND_NAME;
    onclick(e);
  };
  return h('button', { type: 'button', class: 'search-hit', onclick: go },
    title === undefined ? null : userText('strong', title),
    userText('span', m.text ?? m.file?.name ?? m.name ?? '', title === undefined ? {} : { class: 'text-light' }),
    m.ts ? h('time', { class: 'text-light small', dir: 'auto' }, formatTime(m.ts)) : null);
}
