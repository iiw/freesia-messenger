// The emoji of Unicode Technical Standard #51: which text is exactly one
// emoji, and the groups an emoji picker shows. The list is
// vendor/unicode-emoji/emoji.js.

import { GROUPS, VERSION } from '../vendor/unicode-emoji/emoji.js';

export { VERSION as EMOJI_VERSION };

// U+FE0F asks for the emoji form of a character that also has a text form.
// Input methods leave it out at times; the fully-qualified form has it
// wherever the standard puts it.
const SELECTOR = /\uFE0F/g;

let groups = null;
let full = null; // an emoji without selectors -> its fully-qualified form

/** The groups of emoji in the standard's order: arrays of [emoji, ...the same emoji with skin tones]. */
export function emojiGroups() {
  groups ??= GROUPS.map((g) => g.split(' ').map((e) => e.split(',')));
  return groups;
}

/** The fully-qualified form of `text`, or null unless it is exactly one emoji of this version of the standard. */
export function qualify(text) {
  full ??= new Map(emojiGroups().flat(2).map((e) => [e.replace(SELECTOR, ''), e]));
  return full.get(String(text).replace(SELECTOR, '')) ?? null;
}
