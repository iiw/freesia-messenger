// Choosing an emoji for a reaction: the ones used last, and a sheet with
// all of the Unicode standard's (js/emoji.js), group under group, with
// skin tones.

import { h, icon } from './dom.js';
import { t } from '../i18n.js';
import { emojiGroups, qualify } from '../client.js';
import { modal } from './dialogs.js';
import { MOTION } from './motion.js';

// Values kept on this device (client.getLocal): the emoji used last, and
// the skin tone chosen (0 none, 1 to 5, ALL_TONES).
const RECENT = 'emojiRecent';
const TONE = 'emojiTone';

const RECENT_KEPT = 32;
/** How many of them stand over all emoji: two rows on a phone. */
const RECENT_SHOWN = 16;
/** How many emoji the menu of a message offers at once. */
const QUICK = 6;
const DEFAULTS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

const TONES = ['🏻', '🏼', '🏽', '🏾', '🏿'];
const ALL_TONES = 6;

async function recent(client) {
  const list = await client.getLocal(RECENT).catch(() => null);
  return Array.isArray(list) ? list.filter((e) => typeof e === 'string' && qualify(e) === e) : [];
}

/** The emoji offered first: `own`, which the user has put on the message, then the ones used last, filled up with the usual ones. */
export async function quickEmoji(client, own = []) {
  return [...new Set([...own.filter((e) => qualify(e) === e), ...await recent(client), ...DEFAULTS])].slice(0, QUICK);
}

/** Notes that the user put `emoji`. */
export async function usedEmoji(client, emoji) {
  await client.setLocal(RECENT, [emoji, ...(await recent(client)).filter((e) => e !== emoji)].slice(0, RECENT_KEPT));
}

/**
 * The forms of one emoji ([emoji, ...with skin tones]) that the picker shows
 * for a tone: the one with that tone alone, or every form.
 */
export function formsFor(forms, tone) {
  if (!tone || forms.length === 1) return [forms[0]];
  if (tone === ALL_TONES) return forms;
  // two people of the chosen tone, not of two different ones
  const others = TONES.filter((_, i) => i !== tone - 1);
  return [forms.slice(1).find((e) => e.includes(TONES[tone - 1]) && !others.some((o) => e.includes(o))) ?? forms[0]];
}

let pen = null;
let one = 0; // the width of an emoji that every system has

/**
 * The emoji of `list` that this device can draw. All emoji of a font are as
 * wide as each other; one that the font does not have is a box of another
 * width, or its parts side by side. Flags stay: a system without them
 * shows their letters. A font of uneven emoji takes none away.
 */
function drawable(list) {
  if (!pen) {
    pen = document.createElement('canvas').getContext('2d');
    pen.font = '20px sans-serif';
    one = pen.measureText('😀').width;
  }
  const out = list.filter((e) => /^\p{Regional_Indicator}/u.test(e) || Math.abs(pen.measureText(e).width - one) < one / 10);
  return out.length > list.length / 2 ? out : list;
}

/**
 * The arrow keys over the emoji of all groups, which are one stop of the Tab
 * key: {stop(button)} makes `button` that stop. `grids()`: the grids in the
 * order they are on the screen.
 */
function gridArrows(list, grids) {
  let at = null;
  const stop = (btn) => {
    if (at) at.tabIndex = -1;
    at = btn;
    if (at) at.tabIndex = 0;
  };
  list.addEventListener('keydown', (e) => {
    const btn = e.target.closest?.('.emoji-grid > button');
    if (!btn || e.altKey || e.ctrlKey || e.metaKey) return;
    const all = grids();
    const g = all.indexOf(btn.parentNode);
    const cells = all[g].children;
    const i = [...cells].indexOf(btn);
    const columns = getComputedStyle(all[g]).gridTemplateColumns.split(' ').length;
    const ahead = document.documentElement.dir === 'rtl' ? -1 : 1;
    let to;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const n = i + (e.key === 'ArrowRight' ? ahead : -ahead);
      to = n < 0 ? all[g - 1]?.lastElementChild : cells[n] ?? all[g + 1]?.firstElementChild;
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') to = cellBeside(all.map((x) => x.children), g, i, columns, e.key === 'ArrowDown');
    else if (e.key === 'Home') to = all[0].firstElementChild;
    else if (e.key === 'End') to = all.at(-1).lastElementChild;
    else return;
    e.preventDefault();
    if (!to) return;
    stop(to);
    to.focus();
  });
  return { stop };
}

/**
 * The cell under (`down`) or over cell `i` of `grids[g]`, grids of cells one
 * below the other with the same number of columns; in a shorter row its last.
 */
export function cellBeside(grids, g, i, columns, down) {
  const row = (n) => Math.floor(n / columns);
  const last = grids[g].length - 1;
  const column = i % columns;
  if (down) {
    if (row(i) < row(last)) return grids[g][Math.min(i + columns, last)];
    const next = grids[g + 1];
    return next?.[Math.min(column, next.length - 1)];
  }
  if (i >= columns) return grids[g][i - columns];
  const before = grids[g - 1];
  return before?.[Math.min(row(before.length - 1) * columns + column, before.length - 1)];
}

/**
 * The sheet with all emoji, one group under the other, the ones used last on
 * top; a row of buttons leads to each group. Resolves with the emoji chosen,
 * or undefined. `own`: the ones the user has put, marked.
 */
export async function pickEmoji(app, own = []) {
  const { client } = app;
  const last = (await recent(client)).slice(0, RECENT_SHOWN);
  let tone = Number(await client.getLocal(TONE).catch(() => 0)) || 0;
  const names = [t('Smileys and emotion'), t('People and body'), t('Animals and nature'), t('Food and drink'), t('Travel and places'),
    t('Activities'), t('Objects'), t('Symbols'), t('Flags')];
  const groups = emojiGroups().map((g, i) => ({ name: names[i], face: g[0][0], list: () => drawable(g.flatMap((forms) => formsFor(forms, tone))), tones: g.some((f) => f.length > 1) }));
  if (last.length) groups.unshift({ name: t('Used last'), icon: 'clock', list: () => last, tones: false });
  return modal((close, dialog) => {
    dialog.classList.add('sheet');
    const list = h('div', { class: 'emoji-list' });
    const toneRow = h('div', { class: 'emoji-tones', role: 'group', 'aria-label': t('Skin tone') });
    const filled = () => groups.filter((g) => g.grid);
    const keys = gridArrows(list, () => { fill(); return groups.map((g) => g.grid); });
    const cells = (g) => g.list().map((e) => h('button', { type: 'button', class: 'ghost emoji', tabindex: -1, 'aria-pressed': own.includes(e) ? 'true' : null, onclick: () => close(e) }, e));
    /** Puts the next `count` groups into the list. */
    const fill = (count = Infinity) => {
      for (const g of groups.filter((x) => !x.grid).slice(0, count)) {
        g.grid = h('div', { class: 'emoji-grid' }, cells(g));
        g.el = h('section', { role: 'group', 'aria-label': g.name }, h('h4', { 'aria-hidden': 'true' }, g.name), g.grid);
        list.append(g.el);
      }
    };
    const topOf = (g) => g.el.getBoundingClientRect().top - list.getBoundingClientRect().top;
    let current = null;
    const mark = (g) => {
      if (g === current) return;
      current = g;
      // kept in its place, so that the sheet does not jump between groups
      toneRow.style.visibility = g.tones ? '' : 'hidden';
      for (const [x, b] of tabs) b.setAttribute('aria-pressed', String(x === g));
    };
    // the group at the top of the list, once most of its name is there
    list.addEventListener('scroll', () => mark(filled().findLast((g) => topOf(g) < 16) ?? groups[0]), { passive: true });
    const tabs = new Map(groups.map((g) => [g, h('button', { type: 'button', class: 'ghost emoji', 'aria-label': g.name, title: g.name,
      onclick: () => {
        fill();
        list.scrollTop += topOf(g);
        keys.stop(g.grid.firstElementChild);
        mark(g);
      } }, g.icon ? icon(g.icon) : g.face)]));
    const tones = ['✋', ...TONES.map((x) => `✋${x}`), null].map((face, i) => h('button', { type: 'button', class: 'ghost emoji',
      'aria-label': i ? (face ? t('Skin tone {n}', { n: i }) : t('All skin tones')) : t('No skin tone'), title: face ? undefined : t('All skin tones'),
      onclick: () => {
        tone = i;
        client.setLocal(TONE, i).catch((e) => console.warn('emoji tone', e));
        markTone();
        // the same part of the group stays in view, also when all tones make it longer
        const g = current;
        const part = topOf(g) / g.el.offsetHeight;
        for (const x of filled()) if (x.tones) x.grid.replaceChildren(...cells(x));
        list.scrollTop += topOf(g) - part * g.el.offsetHeight;
        keys.stop(g.grid.firstElementChild);
      } }, face ?? icon('dots-three')));
    const markTone = () => tones.forEach((b, i) => b.setAttribute('aria-pressed', String(i === tone)));
    markTone();
    toneRow.append(...tones);
    // what is in view now, the rest once the sheet is up: 1,900 buttons
    fill(last.length ? 2 : 1);
    keys.stop(groups[0].grid.firstElementChild);
    mark(groups[0]);
    const rest = () => {
      if (!dialog.isConnected) return;
      fill(1);
      if (groups.some((g) => !g.grid)) setTimeout(rest);
    };
    setTimeout(rest, MOTION.d3);
    return h('div', { class: 'menu emoji-picker' }, h('h3', null, t('Reactions')),
      h('div', { class: 'emoji-tabs', role: 'group', 'aria-label': t('Groups of emoji') }, [...tabs.values()]),
      list, toneRow,
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Close')));
  }, app);
}
