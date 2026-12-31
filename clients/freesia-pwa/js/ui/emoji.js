// Choosing an emoji for a reaction: the ones used last, and a sheet with
// all of the Unicode standard's (js/emoji.js) by group, with skin tones.

import { h, icon } from './dom.js';
import { t } from '../i18n.js';
import { emojiGroups, qualify } from '../client.js';
import { modal } from './dialogs.js';

// Values kept on this device (client.getLocal): the emoji used last, and
// the skin tone chosen (0 none, 1 to 5, ALL_TONES).
const RECENT = 'emojiRecent';
const TONE = 'emojiTone';

const RECENT_KEPT = 32;
/** How many emoji the menu of a message offers at once. */
const QUICK = 6;
const DEFAULTS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

const TONES = ['🏻', '🏼', '🏽', '🏾', '🏿'];
const ALL_TONES = 6;

async function recent(client) {
  const list = await client.getLocal(RECENT).catch(() => null);
  return Array.isArray(list) ? list.filter((e) => typeof e === 'string' && qualify(e) === e) : [];
}

/** The emoji offered first: the ones used last, filled up with the usual ones. */
export async function quickEmoji(client) {
  return [...new Set([...await recent(client), ...DEFAULTS])].slice(0, QUICK);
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

/** The arrow keys move over the grid of emoji, which is one stop of the Tab key. */
function gridArrows(grid) {
  const move = (from, to) => {
    if (!to) return;
    if (from) from.tabIndex = -1;
    to.tabIndex = 0;
    to.focus();
  };
  grid.addEventListener('keydown', (e) => {
    const btn = e.target.closest?.('button');
    if (!btn || e.altKey || e.ctrlKey || e.metaKey) return;
    const all = [...grid.children];
    const i = all.indexOf(btn);
    const row = all.findIndex((b) => b.offsetTop > all[0].offsetTop); // how many in a row; -1: only one row
    const ahead = document.documentElement.dir === 'rtl' ? -1 : 1;
    const step = { ArrowRight: ahead, ArrowLeft: -ahead, ArrowDown: row, ArrowUp: -row }[e.key];
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : step === undefined || (row < 0 && /Down|Up/.test(e.key)) ? null : i + step;
    if (to === null) return;
    e.preventDefault();
    move(btn, all[to]);
  });
}

/** The sheet with all emoji; resolves with the one chosen, or undefined. */
export async function pickEmoji(app) {
  const { client } = app;
  const last = await recent(client);
  let tone = Number(await client.getLocal(TONE).catch(() => 0)) || 0;
  const names = [t('Smileys and emotion'), t('People and body'), t('Animals and nature'), t('Food and drink'), t('Travel and places'),
    t('Activities'), t('Objects'), t('Symbols'), t('Flags')];
  const groups = emojiGroups().map((g, i) => ({ name: names[i], face: g[0][0], list: () => drawable(g.flatMap((forms) => formsFor(forms, tone))), tones: g.some((f) => f.length > 1) }));
  if (last.length) groups.unshift({ name: t('Used last'), icon: 'clock', list: () => last, tones: false });
  return modal((close, dialog) => {
    dialog.classList.add('sheet');
    const title = h('h3', { 'aria-live': 'polite' });
    const grid = h('div', { class: 'emoji-grid' });
    gridArrows(grid);
    const toneRow = h('div', { class: 'emoji-tones', role: 'group', 'aria-label': t('Skin tone') });
    let open = groups[0];
    const show = (g) => {
      open = g;
      title.textContent = g.name;
      grid.replaceChildren(...g.list().map((e, i) => h('button', { type: 'button', class: 'ghost emoji', tabindex: i ? -1 : 0, onclick: () => close(e) }, e)));
      grid.scrollTop = 0;
      // kept in its place, so that the sheet does not jump between groups
      toneRow.style.visibility = g.tones ? '' : 'hidden';
      for (const [x, b] of tabs) b.setAttribute('aria-pressed', String(x === g));
    };
    const tabs = new Map(groups.map((g) => [g, h('button', { type: 'button', class: 'ghost emoji', 'aria-label': g.name, title: g.name, onclick: () => show(g) }, g.icon ? icon(g.icon) : g.face)]));
    const tones = ['✋', ...TONES.map((x) => `✋${x}`), null].map((face, i) => h('button', { type: 'button', class: 'ghost emoji',
      'aria-label': i ? (face ? t('Skin tone {n}', { n: i }) : t('All skin tones')) : t('No skin tone'), title: face ? undefined : t('All skin tones'),
      onclick: () => {
        tone = i;
        client.setLocal(TONE, i).catch((e) => console.warn('emoji tone', e));
        markTone();
        show(open);
      } }, face ?? icon('dots-three')));
    const markTone = () => tones.forEach((b, i) => b.setAttribute('aria-pressed', String(i === tone)));
    markTone();
    toneRow.append(...tones);
    show(open);
    return h('div', { class: 'menu emoji-picker' }, title,
      h('div', { class: 'emoji-tabs', role: 'group', 'aria-label': t('Groups of emoji') }, [...tabs.values()]),
      grid, toneRow,
      h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => close() }, t('Close')));
  }, app);
}
