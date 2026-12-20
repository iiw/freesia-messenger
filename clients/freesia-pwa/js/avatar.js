// Avatars: a picture of a person drawn on the device from a 32-byte seed
// (the `person` style of docs/research/avatars/, chosen by the author on
// 2026-12-13). The seed comes from the chat's secret (`avatarSeed()`
// below), so both sides of a chat see the same picture and it belongs to
// the chat, not to the person; a group has a picture of three people and
// a small one per member.
//
// Pure functions from bytes (or a secret) to an SVG string: no randomness, no network,
// no `style` attributes (the CSP allows presentation attributes only) and
// no user text. The drawing is frozen by test/avatar.test.js: a change
// that changes a picture changes everyone's pictures, so it takes a new
// label (freesia/avatar/v2) instead.

import { H } from './crypto.js';
import { utf8 } from './json.js';

/**
 * Reads choices from the seed without reusing its bits: the seed is one
 * 256-bit number, and choosing 1 of k takes its remainder by k and divides
 * it by k. Every choice is uniform, and the first choices (made for the
 * most visible features) depend on all bits.
 */
function reader(seed) {
  let x = 0n;
  for (const b of seed) x = (x << 8n) | BigInt(b);
  return {
    pick(k) {
      const v = Number(x % BigInt(k));
      x /= BigInt(k);
      return v;
    },
    item(list) { return list[this.pick(list.length)]; },
  };
}

/** OKLCH (L 0..1, C, H degrees) to an sRGB hex colour, clipped to the gamut. */
function oklch(L, C, H) {
  const h = (H * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return '#' + lin.map((c) => {
    const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.max(c, 0) ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  }).join('');
}

// Twelve hues, equal steps in OKLCH, so that each looks as far from the
// next as any other pair.
const HUES = Array.from({ length: 12 }, (_, i) => 15 + i * 30);

const svg = (view, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}">${body}</svg>`;
const r1 = (n) => Math.round(n * 100) / 100;

const SKIN = ['#f7d9c4', '#eec3a3', '#dba27c', '#bd7f59', '#8f5b3c', '#603d29'];
const HAIR = ['#2a2321', '#4b3226', '#7b4f2e', '#a5562f', '#dab36f', '#a9a49f', '#3d63c9', '#c4569a'];

/**
 * A person from the shoulders up, in parts chosen from the seed: the
 * background and the clothes (each one of 12 hues, never the same), the
 * skin (6 tones), the head's shape (4), the hair (8 styles, 8 colours,
 * among them two that are not natural), the eyes (6), the brows (4), the
 * mouth (6), glasses (2 of 5 times), a beard or a moustache (2 of 6), the
 * neckline (3) and blush (2). About 30 bits, of which the big parts (hair,
 * colours, glasses) are the ones a person notices.
 */
export function person(seed, { bare = false } = {}) {
  const r = reader(seed);
  const bgHue = r.pick(12);
  const clothHue = (bgHue + 2 + r.pick(9)) % 12; // at least 60 degrees away
  const skin = r.item(SKIN);
  const head = r.pick(4);
  const hairStyle = r.pick(8);
  const hairIndex = r.pick(HAIR.length);
  const hair = HAIR[hairIndex];
  // a beard in blue or pink looked like a mask: those keep a dark brown one
  const beard = hairIndex >= 6 ? HAIR[1] : hair;
  const eyes = r.pick(6);
  const brows = r.pick(4);
  const mouth = r.pick(6);
  const glasses = r.pick(5); // 0, 1: glasses; else none
  const facial = r.pick(6); // 0: moustache, 1: beard; else none
  const neck = r.pick(3);
  const blush = r.pick(2);

  const bg = oklch(0.9, 0.06, HUES[bgHue]);
  const cloth = oklch(0.6, 0.14, HUES[clothHue]);
  const clothDark = oklch(0.48, 0.12, HUES[clothHue]);
  const ink = '#2a2321';
  const shade = oklch(0.5, 0.05, 40);

  // the head: an ellipse or a rounded box, centred at (32, 28)
  const [rx, ry] = [[12, 13], [11, 14], [13.5, 12.5], [12, 13]][head];
  const top = 28 - ry;
  const headShape = head === 3
    ? `<rect x="${32 - rx}" y="${top}" width="${2 * rx}" height="${2 * ry}" rx="8" fill="${skin}"/>`
    : `<ellipse cx="32" cy="28" rx="${rx}" ry="${ry}" fill="${skin}"/>`;
  const L = 32 - rx;
  const R = 32 + rx;

  let back = ''; // drawn before the head (long hair)
  let front = ''; // drawn over the head (fringe, cap)
  // a cap of hair over the top of the head, down to `y` at the temples
  const cap = (y, lift = 4) => `<path d="M${L - 1} ${y}C${L - 2} ${top - lift} ${R + 2} ${top - lift} ${R + 1} ${y}C${R - 2} ${top + 6} ${L + 2} ${top + 6} ${L - 1} ${y}z" fill="${hair}"/>`;
  switch (hairStyle) {
    case 0: // short
      front = cap(24);
      break;
    case 1: // long, past the shoulders
      back = `<path d="M${L - 3} 48C${L - 5} ${top - 2} ${R + 5} ${top - 2} ${R + 3} 48z" fill="${hair}"/>`;
      front = cap(26, 3);
      break;
    case 2: // a bun on top
      back = `<circle cx="32" cy="${top - 2}" r="6" fill="${hair}"/>`;
      front = cap(24);
      break;
    case 3: { // curly
      let c = '';
      for (let i = 0; i <= 6; i++) {
        const a = Math.PI * (1 - i / 6);
        c += `<circle cx="${r1(32 + (rx + 0.5) * Math.cos(a))}" cy="${r1(27 - (ry + 0.5) * Math.sin(a))}" r="4.6" fill="${hair}"/>`;
      }
      front = c;
      break;
    }
    case 4: // spiky
      front = `<path d="M${L - 1} 25L${L} ${top + 1}L${L + 4} ${top - 4}L${L + 7} ${top}L32 ${top - 6}L${R - 7} ${top}L${R - 4} ${top - 4}L${R} ${top + 1}L${R + 1} 25C${R - 3} ${top + 5} ${L + 3} ${top + 5} ${L - 1} 25z" fill="${hair}"/>`;
      break;
    case 5: // a side parting with a sweep
      front = `<path d="M${L - 1} 27C${L - 2} ${top - 4} ${R + 2} ${top - 4} ${R + 1} 25C${R - 6} ${top + 3} ${L + 9} ${top + 2} ${L + 3} ${top + 12}C${L + 1} ${top + 10} ${L} ${top + 12} ${L - 1} 27z" fill="${hair}"/>`;
      break;
    case 6: // a bob to the chin
      back = `<path d="M${L - 3} 36C${L - 5} ${top - 3} ${R + 5} ${top - 3} ${R + 3} 36z" fill="${hair}"/>`;
      front = `<path d="M${L - 2} 30C${L - 3} ${top - 3} ${R + 3} ${top - 3} ${R + 2} 30C${R} ${top + 7} ${L} ${top + 7} ${L - 2} 30z" fill="${hair}"/>`;
      break;
    default: // none
      break;
  }

  // the face
  const ey = 29;
  const ex = [27, 37];
  let face = '';
  switch (eyes) {
    case 0: face += ex.map((x) => `<circle cx="${x}" cy="${ey}" r="1.7" fill="${ink}"/>`).join(''); break;
    case 1: face += ex.map((x) => `<circle cx="${x}" cy="${ey}" r="2.6" fill="#fff"/><circle cx="${x}" cy="${ey + 0.4}" r="1.5" fill="${ink}"/>`).join(''); break;
    case 2: face += ex.map((x) => `<path d="M${x - 2} ${ey + 1}Q${x} ${ey - 2} ${x + 2} ${ey + 1}" fill="none" stroke="${ink}" stroke-width="1.3" stroke-linecap="round"/>`).join(''); break;
    case 3: face += ex.map((x) => `<ellipse cx="${x}" cy="${ey}" rx="1.3" ry="2.1" fill="${ink}"/>`).join(''); break;
    case 4: face += ex.map((x) => `<path d="M${x - 2} ${ey}h4" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/>`).join(''); break;
    default: face += `<circle cx="${ex[0]}" cy="${ey}" r="1.7" fill="${ink}"/><path d="M${ex[1] - 2} ${ey + 0.5}Q${ex[1]} ${ey - 1.5} ${ex[1] + 2} ${ey + 0.5}" fill="none" stroke="${ink}" stroke-width="1.3" stroke-linecap="round"/>`; break;
  }
  const by = ey - 4.5;
  switch (brows) {
    case 1: face += ex.map((x) => `<path d="M${x - 2.2} ${by}h4.4" stroke="${hair}" stroke-width="1.3" stroke-linecap="round"/>`).join(''); break;
    case 2: face += ex.map((x) => `<path d="M${x - 2.2} ${by + 0.5}Q${x} ${by - 1.5} ${x + 2.2} ${by + 0.5}" fill="none" stroke="${hair}" stroke-width="1.3" stroke-linecap="round"/>`).join(''); break;
    case 3: face += `<path d="M${ex[0] - 2.2} ${by - 0.8}L${ex[0] + 2.2} ${by + 0.6}M${ex[1] - 2.2} ${by + 0.6}L${ex[1] + 2.2} ${by - 0.8}" stroke="${hair}" stroke-width="1.3" stroke-linecap="round"/>`; break;
    default: break;
  }
  const my = 35;
  switch (mouth) {
    case 0: face += `<path d="M28 ${my}Q32 ${my + 3.5} 36 ${my}" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/>`; break;
    case 1: face += `<path d="M27.5 ${my - 0.5}Q32 ${my - 0.5} 36.5 ${my - 0.5}Q36 ${my + 4} 32 ${my + 4}Q28 ${my + 4} 27.5 ${my - 0.5}z" fill="${ink}"/><path d="M29.5 ${my + 2.6}Q32 ${my + 1.6} 34.5 ${my + 2.6}Q32 ${my + 4} 29.5 ${my + 2.6}z" fill="#e36d6d"/>`; break;
    case 2: face += `<path d="M29 ${my + 0.5}h6" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/>`; break;
    case 3: face += `<ellipse cx="32" cy="${my + 0.8}" rx="1.6" ry="2" fill="${ink}"/>`; break;
    case 4: face += `<path d="M28.5 ${my + 1}Q32 ${my + 2} 35.5 ${my - 1}" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/>`; break;
    default: face += `<path d="M27.5 ${my}Q32 ${my + 3} 36.5 ${my}" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/><path d="M31 ${my + 1.6}q1 3 2 0z" fill="#e36d6d"/>`; break;
  }
  if (blush) face += `<ellipse cx="${ex[0] - 2}" cy="${ey + 4.5}" rx="2.2" ry="1.3" fill="#ef8a8a" opacity="0.45"/><ellipse cx="${ex[1] + 2}" cy="${ey + 4.5}" rx="2.2" ry="1.3" fill="#ef8a8a" opacity="0.45"/>`;
  if (facial === 0) face += `<path d="M28 ${my - 2}Q32 ${my - 4.5} 36 ${my - 2}Q32 ${my - 0.8} 28 ${my - 2}z" fill="${beard}"/>`;
  if (facial === 1) face = `<path d="M${L + 1} 29C${L + 1} 44 ${R - 1} 44 ${R - 1} 29C${R - 2} 36 ${L + 2} 36 ${L + 1} 29z" fill="${beard}"/>` + face;
  if (glasses < 2) {
    const g = glasses === 0
      ? ex.map((x) => `<circle cx="${x}" cy="${ey}" r="4" fill="none" stroke="${ink}" stroke-width="1.2"/>`).join('')
      : ex.map((x) => `<rect x="${x - 4.2}" y="${ey - 3.2}" width="8.4" height="6.4" rx="1.6" fill="none" stroke="${ink}" stroke-width="1.2"/>`).join('');
    face += g + `<path d="M${ex[0] + 4} ${ey}h${ex[1] - ex[0] - 8}" stroke="${ink}" stroke-width="1.2"/>`;
  }

  // the shoulders, the neck and the ears
  const body = `<path d="M6 64C6 50 18 43.5 32 43.5C46 43.5 58 50 58 64z" fill="${cloth}"/>`;
  const neckline = [
    `<path d="M26 44Q32 50 38 44z" fill="${skin}"/>`,
    `<path d="M26.5 43.8L32 52L37.5 43.8z" fill="${skin}"/>`,
    `<path d="M22 46Q32 40 42 46Q32 52 22 46z" fill="${clothDark}"/>`,
  ][neck];
  const neckRect = `<rect x="27" y="36" width="10" height="9" fill="${skin}"/><rect x="27" y="36" width="10" height="3" fill="${shade}" opacity="0.18"/>`;
  const ears = `<circle cx="${L}" cy="29" r="2.6" fill="${skin}"/><circle cx="${R}" cy="29" r="2.6" fill="${skin}"/>`;
  // bare: without the background, for a group picture (group())
  const content = `${bare ? '' : `<rect width="64" height="64" fill="${bg}"/>`}${back}${body}${neckRect}${neckline}${ears}${headShape}${face}${front}`;
  // a closer view than the 64x64 drawing: the face fills the circle
  return svg('6 4 52 52', content);
}

/**
 * A group's picture: three people, two behind and one in front, on one
 * background. `seeds` holds four seeds: the front person, the one on the
 * left, the one on the right, and the background's hue.
 */
export function group(seeds) {
  const one = (s) => person(s, { bare: true }).replace(/^<svg[^>]*>|<\/svg>$/g, '');
  const bg = oklch(0.9, 0.05, HUES[reader(seeds[3]).pick(12)]);
  // each person is a 64x64 drawing placed and scaled in a 64x64 frame
  const place = (s, x, y, k) => `<g transform="translate(${x} ${y}) scale(${k})">${one(s)}</g>`;
  return svg('0 0 64 64', `<rect width="64" height="64" fill="${bg}"/>`
    + place(seeds[1], -8, 10, 0.62) + place(seeds[2], 32, 10, 0.62) + place(seeds[0], 10, 16, 0.75));
}

/**
 * A seed for the pictures below: BLAKE2b keyed with the chat's secret under a
 * label of its own, outside the draft's "freesia/v1/" derivations, so a
 * picture shows nothing of the secret or of what the protocol derives.
 */
export function avatarSeed(secret, label = '') {
  return H(utf8('freesia/avatar/v1' + label), 32, secret);
}

/** A chat's picture from its secret: a person for a direct chat, three people for a group. */
export function chatPicture(secret, kind) {
  return kind === 'group'
    ? group([0, 1, 2, 3].map((i) => avatarSeed(secret, `/group/${i}`)))
    : person(avatarSeed(secret));
}

/** A group member's picture from the group's secret and the member's `from`. */
export function memberPicture(secret, from) {
  return person(avatarSeed(secret, `/member/${from}`));
}
