// Pictures and colours of people and chats: avatars drawn from a chat's
// key (js/avatar.js through the client), a hue for each name and the
// first letter of a name.

import { h, icon } from './dom.js';

// Eight hues far enough apart to tell names and avatars apart (oklch).
const HUES = [25, 65, 100, 145, 190, 235, 285, 330];

/**
 * A hue for a name or an id: the same text always gets the same colour.
 * CSS uses it through the custom property --hue (set with CSSOM, never a
 * style attribute: the CSP forbids those).
 */
function hueOf(text) {
  // FNV-1a
  let x = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    x ^= text.charCodeAt(i);
    x = Math.imul(x, 0x01000193);
  }
  return HUES[(x >>> 0) % HUES.length];
}

/** Sets --hue on an element from `text`; returns the element. */
export function withHue(el, text) {
  el.style.setProperty('--hue', String(hueOf(String(text ?? ''))));
  return el;
}

let svgParser = null; // made on first use: tests import this module in Node

/**
 * A picture the app drew itself (an SVG string from js/avatar.js, never
 * user text) in a span of class `cls`, hidden from screen readers: the
 * name stands next to it.
 */
export function picture(svgText, cls) {
  svgParser ??= new DOMParser();
  const svg = document.importNode(svgParser.parseFromString(svgText, 'image/svg+xml').documentElement, true);
  return h('span', { class: cls, 'aria-hidden': 'true' }, svg);
}

/** A group member's small picture, or null when there is none. */
export function memberPicture(client, chatId, from) {
  if (!from) return null;
  try {
    return picture(client.memberAvatar(chatId, from), 'member-pic');
  } catch {
    return null;
  }
}

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** The characters of a text as a reader counts them: a letter with its marks, a whole emoji. */
export function graphemes(text) {
  return segmenter ? [...segmenter.segment(text)].map((s) => s.segment) : Array.from(text);
}

/** The first letter, digit or emoji of a name, upper case, for an avatar; '' if there is none. */
export function initial(name) {
  const first = graphemes(name || '').find((g) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(g));
  return first ? first.toLocaleUpperCase() : '';
}

/**
 * A round avatar: the chat's picture (js/avatar.js, the same on both
 * sides), or, for a chat this device has no secret of, the first letter of
 * its name on a colour of its own, or an icon.
 */
export function avatar(client, c) {
  try {
    return picture(client.avatar(c.id), 'chat-icon picture');
  } catch { /* not a chat of this device: the letter */ }
  const letter = initial(c.title || c.peerName || '');
  const el = h('span', { class: letter ? 'chat-icon letter' : 'chat-icon', 'aria-hidden': 'true' },
    letter || icon(c.kind === 'group' ? 'users-three' : 'user'));
  return letter ? withHue(el, c.id) : el;
}
