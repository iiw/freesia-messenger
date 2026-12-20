// Avatar prototypes for Freesia: pictures drawn on the device from a
// 32-byte seed, the same on both sides of a chat. A research prototype,
// not part of any client yet (see README.md in this folder).
//
// Every style is a pure function from the seed's bytes to an SVG string:
// no randomness, no network, no `style` attributes (the PWA's CSP allows
// presentation attributes only). The art is drawn here, from simple
// shapes, so it is ours under the repository's MIT licence.
//
// The seed: SHA-256 of the label "freesia/avatar/v1" followed by the chat
// key (seedFrom() below). The label keeps this use of the key apart from
// every other one, and the picture shows nothing of the key.

const LABEL = 'freesia/avatar/v1';

/** The 32-byte seed for a chat key (bytes), with WebCrypto or node:crypto. */
export async function seedFrom(keyBytes) {
  const label = new TextEncoder().encode(LABEL);
  const input = new Uint8Array(label.length + keyBytes.length);
  input.set(label);
  input.set(keyBytes, label.length);
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', input));
}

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

// ---- colour ----------------------------------------------------------------

/** OKLCH (L 0..1, C, H degrees) to an sRGB hex colour, clipped to the gamut. */
export function oklch(L, C, H) {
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

/** WCAG contrast ratio of two hex colours. */
export function contrast(c1, c2) {
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(c1), lum(c2)].sort((p, q) => q - p);
  return (a + 0.05) / (b + 0.05);
}

const svg = (view, body, label) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}" role="img" aria-label="${label}">${body}</svg>`;
const r1 = (n) => Math.round(n * 100) / 100;

// ---- 1. pixels: a mirrored 5x5 grid ---------------------------------------

/**
 * A 5x5 grid mirrored around its middle column (15 free cells), in one of
 * 12 hues on a light tint of the same hue. A grid with fewer than 5 or more
 * than 11 of the 15 cells filled looks empty or like a block; the next
 * choice is taken then, the same on both sides. About 15 + 3.6 bits.
 */
export function pixels(seed) {
  const r = reader(seed);
  const hue = r.item(HUES);
  let cells;
  for (let tries = 0; tries < 16; tries++) {
    cells = Array.from({ length: 15 }, () => r.pick(2));
    const n = cells.reduce((p, q) => p + q, 0);
    if (n >= 5 && n <= 11) break;
  }
  const fg = oklch(0.58, 0.15, hue);
  const bg = oklch(0.95, 0.03, hue);
  let d = '';
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 3; col++) {
      if (!cells[row * 3 + col]) continue;
      for (const x of col === 2 ? [2] : [col, 4 - col]) d += `M${x} ${row}h1v1h-1z`;
    }
  }
  return svg('-1 -1 7 7', `<rect x="-1" y="-1" width="7" height="7" fill="${bg}"/><path d="${d}" fill="${fg}" shape-rendering="crispEdges"/>`, 'pixels');
}

// ---- 2. quilt: a 3x3 of rotated tiles --------------------------------------

// Tiles on a 4x4 lattice of one cell (0..4), as polygons. Our own table,
// after the idea of Don Park's 9-block identicon (2007).
const TILES = [
  [[0, 0], [4, 0], [0, 4]], // half
  [[0, 0], [4, 0], [4, 4], [0, 4]], // full
  [[2, 0], [4, 2], [2, 4], [0, 2]], // diamond
  [[0, 0], [4, 0], [2, 4]], // arrow
  [[0, 0], [2, 0], [2, 4], [0, 4]], // bar
  [[0, 0], [4, 0], [4, 2], [2, 2], [2, 4], [0, 4]], // corner
  [[0, 0], [2, 2], [0, 4]], // spike
  [[1, 1], [3, 1], [3, 3], [1, 3]], // square
  [[0, 0], [4, 2], [0, 4]], // wedge
  [[0, 2], [2, 0], [4, 2], [4, 4], [0, 4]], // house
  [[0, 0], [4, 4], [0, 4]], // slope
  [[0, 0], [3, 0], [0, 3]], // small half
];
// The middle tile must look the same turned, so only these.
const MIDDLES = [1, 2, 7];

/**
 * Don Park's 9-block idea with our own tiles: one tile for the four
 * corners and one for the four sides, each turned a quarter more at every
 * position, and a symmetric one in the middle; any of them may be
 * inverted. Two colours of one hue family. About 210,000 distinct
 * pictures (17.7 bits): many tiles look the same turned.
 */
export function quilt(seed) {
  const r = reader(seed);
  const hue = r.item(HUES);
  const corner = r.pick(TILES.length);
  const side = r.pick(TILES.length);
  const middle = r.item(MIDDLES);
  const turnC = r.pick(4);
  const turnS = r.pick(4);
  const [invC, invS, invM] = [r.pick(2), r.pick(2), r.pick(4) === 0 ? 1 : 0];
  const fg = oklch(0.55, 0.14, hue);
  const bg = oklch(0.96, 0.02, hue);
  const cell = (tile, x, y, turn, inv) => {
    const pts = TILES[tile].map(([px, py]) => {
      let [u, v] = [px - 2, py - 2];
      for (let i = 0; i < turn; i++) [u, v] = [-v, u];
      return `${x * 4 + u + 2} ${y * 4 + v + 2}`;
    });
    const shape = `M${pts.join('L')}z`;
    // inverted: the cell filled, the tile cut out of it (even-odd rule)
    // a thin outline of the same colour closes the hairline seams between tiles
    const edge = `fill="${fg}" stroke="${fg}" stroke-width="0.06" stroke-linejoin="round"`;
    return inv ? `<path d="M${x * 4} ${y * 4}h4v4h-4z${shape}" fill-rule="evenodd" ${edge}/>` : `<path d="${shape}" ${edge}/>`;
  };
  let body = `<rect width="12" height="12" fill="${bg}"/>`;
  const corners = [[0, 0], [2, 0], [2, 2], [0, 2]];
  const sides = [[1, 0], [2, 1], [1, 2], [0, 1]];
  corners.forEach(([x, y], i) => { body += cell(corner, x, y, turnC + i, invC); });
  sides.forEach(([x, y], i) => { body += cell(side, x, y, turnS + i, invS); });
  body += cell(middle, 1, 1, 0, invM);
  // the 12x12 square fits inside a circle cut from the 18x18 view
  return svg('-3 -3 18 18', `<rect x="-3" y="-3" width="18" height="18" fill="${bg}"/>${body}`, 'quilt');
}

// ---- 3. people: a person from the shoulders up ------------------------------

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
  return svg('6 4 52 52', content, 'person');
}

// ---- 4. creatures: a friendly blob ------------------------------------------

/**
 * A round creature: a body of one of 12 hues (a superellipse squeezed one
 * of 4 ways), one, two or three eyes, a mouth (5), and a top: ears, horns,
 * antennae, a tuft, spikes, a sprout, one horn or nothing (8). Spots or
 * stripes or neither (3) and a belly (2). About 19.5 bits; a style with no skin tones or genders in it.
 */
export function creature(seed) {
  const r = reader(seed);
  const hue = r.pick(12);
  const bgHue = (hue + 3 + r.pick(7)) % 12;
  const squeeze = r.pick(4);
  const eyeCount = [1, 2, 2, 3][r.pick(4)];
  const eyeSize = r.pick(3);
  const mouth = r.pick(5);
  const topKind = r.pick(8);
  const spots = r.pick(3); // 0 none, 1 spots, 2 stripes
  const belly = r.pick(2);

  const fill = oklch(0.66, 0.15, HUES[hue]);
  const dark = oklch(0.45, 0.13, HUES[hue]);
  const light = oklch(0.86, 0.07, HUES[hue]);
  const bg = oklch(0.93, 0.04, HUES[bgHue]);
  const ink = '#2a2321';
  const [w, h] = [[20, 20], [22, 18], [18, 22], [21, 21]][squeeze];
  const cx = 32;
  const cy = 38;
  // a superellipse body (n = 2.6): rounder than a box, fuller than a circle
  let d = '';
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * 2 * Math.PI;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const x = cx + w * Math.sign(c) * Math.abs(c) ** (2 / 2.6);
    const y = cy + h * Math.sign(s) * Math.abs(s) ** (2 / 2.6);
    d += `${i ? 'L' : 'M'}${r1(x)} ${r1(y)}`;
  }
  const yTop = cy - h;
  let top = '';
  switch (topKind) {
    case 0: top = `<path d="M${cx - 13} ${yTop + 6}L${cx - 15} ${yTop - 8}L${cx - 5} ${yTop + 1}zM${cx + 13} ${yTop + 6}L${cx + 15} ${yTop - 8}L${cx + 5} ${yTop + 1}z" fill="${fill}"/>`; break; // ears
    case 1: top = `<path d="M${cx - 10} ${yTop + 3}Q${cx - 16} ${yTop - 6} ${cx - 11} ${yTop - 9}Q${cx - 9} ${yTop - 3} ${cx - 5} ${yTop + 1}zM${cx + 10} ${yTop + 3}Q${cx + 16} ${yTop - 6} ${cx + 11} ${yTop - 9}Q${cx + 9} ${yTop - 3} ${cx + 5} ${yTop + 1}z" fill="${light}"/>`; break; // horns
    case 2: top = `<path d="M${cx - 6} ${yTop + 2}L${cx - 10} ${yTop - 9}M${cx + 6} ${yTop + 2}L${cx + 10} ${yTop - 9}" stroke="${dark}" stroke-width="1.6" stroke-linecap="round"/><circle cx="${cx - 10}" cy="${yTop - 10}" r="2.6" fill="${dark}"/><circle cx="${cx + 10}" cy="${yTop - 10}" r="2.6" fill="${dark}"/>`; break; // antennae
    case 3: top = `<path d="M${cx - 6} ${yTop + 3}Q${cx - 6} ${yTop - 8} ${cx} ${yTop - 6}Q${cx - 2} ${yTop - 2} ${cx + 1} ${yTop - 9}Q${cx + 7} ${yTop - 4} ${cx + 6} ${yTop + 3}z" fill="${dark}"/>`; break; // tuft
    case 4: top = `<path d="M${cx - 12} ${yTop + 4}L${cx - 8} ${yTop - 6}L${cx - 4} ${yTop + 1}L${cx} ${yTop - 9}L${cx + 4} ${yTop + 1}L${cx + 8} ${yTop - 6}L${cx + 12} ${yTop + 4}z" fill="${dark}"/>`; break; // spikes
    case 5: top = `<path d="M${cx} ${yTop + 2}V${yTop - 5}" stroke="#4f8a3c" stroke-width="1.6" stroke-linecap="round"/><path d="M${cx} ${yTop - 5}Q${cx + 2} ${yTop - 13} ${cx + 10} ${yTop - 11}Q${cx + 7} ${yTop - 4} ${cx} ${yTop - 5}z" fill="#6db36a"/><path d="M${cx} ${yTop - 4}Q${cx - 2} ${yTop - 10} ${cx - 8} ${yTop - 9}Q${cx - 6} ${yTop - 3} ${cx} ${yTop - 4}z" fill="#8cc97a"/>`; break; // a sprout
    case 6: top = `<path d="M${cx - 4} ${yTop + 2}L${cx} ${yTop - 12}L${cx + 4} ${yTop + 2}z" fill="${light}"/>`; break; // one horn
    default: break;
  }
  let face = '';
  const er = [3.2, 4.2, 5.2][eyeSize] * (eyeCount === 3 ? 0.8 : 1);
  const ey = cy - h * 0.25;
  const xs = eyeCount === 1 ? [cx] : eyeCount === 2 ? [cx - 7, cx + 7] : [cx - 9, cx, cx + 9];
  for (const x of xs) {
    const y = eyeCount === 3 && x === cx ? ey - 3 : ey;
    face += `<circle cx="${x}" cy="${y}" r="${er}" fill="#fff"/><circle cx="${r1(x + er * 0.2)}" cy="${r1(y + er * 0.15)}" r="${r1(er * 0.55)}" fill="${ink}"/>`;
  }
  const my = cy + h * 0.3;
  switch (mouth) {
    case 0: face += `<path d="M${cx - 6} ${my}Q${cx} ${my + 6} ${cx + 6} ${my}" fill="none" stroke="${ink}" stroke-width="1.6" stroke-linecap="round"/>`; break;
    case 1: face += `<path d="M${cx - 7} ${my - 1}Q${cx} ${my - 1} ${cx + 7} ${my - 1}Q${cx + 6} ${my + 7} ${cx} ${my + 7}Q${cx - 6} ${my + 7} ${cx - 7} ${my - 1}z" fill="${ink}"/><path d="M${cx - 4.5} ${my - 1}l1.5 3l1.5 -3zM${cx + 1.5} ${my - 1}l1.5 3l1.5 -3z" fill="#fff"/>`; break; // fangs
    case 2: face += `<path d="M${cx - 5} ${my + 1}h10" stroke="${ink}" stroke-width="1.6" stroke-linecap="round"/>`; break;
    case 3: face += `<ellipse cx="${cx}" cy="${my + 1.5}" rx="2.6" ry="3.2" fill="${ink}"/>`; break;
    default: face += `<path d="M${cx - 7} ${my + 1}q2.3 -3 4.6 0t4.6 0t4.6 0" fill="none" stroke="${ink}" stroke-width="1.6" stroke-linecap="round"/>`; break;
  }
  const bellyShape = belly ? `<ellipse cx="${cx}" cy="${cy + h * 0.55}" rx="${r1(w * 0.55)}" ry="${r1(h * 0.38)}" fill="${light}"/>` : '';
  const stripes = spots === 2 ? [-0.55, -0.2].map((k) => `<path d="M${r1(cx - w * 0.75)} ${r1(cy + h * k)}Q${cx} ${r1(cy + h * k - 5)} ${r1(cx + w * 0.75)} ${r1(cy + h * k)}" fill="none" stroke="${dark}" stroke-width="2.4" stroke-linecap="round" opacity="0.45"/>`).join('') : '';
  const spotShapes = spots === 1 ? `<circle cx="${cx - w * 0.6}" cy="${cy + 2}" r="2.2" fill="${dark}" opacity="0.5"/><circle cx="${cx + w * 0.65}" cy="${cy - 4}" r="1.6" fill="${dark}" opacity="0.5"/><circle cx="${cx + w * 0.5}" cy="${cy + 6}" r="1.8" fill="${dark}" opacity="0.5"/>` : '';
  const content = `<rect width="64" height="64" fill="${bg}"/>${top}<path d="${d}z" fill="${fill}"/>${bellyShape}${stripes}${spotShapes}${face}`;
  return svg('0 0 64 64', content, 'creature');
}

// ---- 5. shapes: an abstract composition ------------------------------------

/**
 * Three shapes over a background, after the Bauhaus posters: a big circle
 * pushed towards one of the four sides of the picture, a second shape
 * (square, triangle, half circle or ring) on the opposite side, turned,
 * and a small accent (a dot, a bar or nothing) between them. The colours
 * are four hues a quarter of the circle apart, from a start picked by the
 * seed, shuffled over the background and the shapes. About 17 bits distinct (the
 * palettes and turns repeat), all of
 * them big.
 */
export function shapes(seed) {
  const r = reader(seed);
  const start = r.pick(12);
  const palette = [0, 3, 6, 9].map((k) => (start + k) % 12);
  const order = [0, 1, 2, 3];
  for (let i = 3; i > 0; i--) { const j = r.pick(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
  const [bgI, aI, bI, cI] = order.map((k) => palette[k]);
  const side = r.pick(4); // where the big circle leans: 0 up-left, 1 up-right, 2 down-right, 3 down-left
  const big = [20, 23, 26][r.pick(3)];
  const kind = r.pick(4); // square, triangle, half circle, ring
  const size = [11, 13, 15][r.pick(3)];
  const turn = r.pick(8) * 45;
  const accent = r.pick(3); // dot, bar, nothing

  const dir = [[-1, -1], [1, -1], [1, 1], [-1, 1]][side];
  const A = [32 + dir[0] * 9, 32 + dir[1] * 9];
  const B = [32 - dir[0] * 12, 32 - dir[1] * 12];
  const C = [32 + dir[1] * 14, 32 - dir[0] * 14]; // across the line from A to B
  const fill = (i, L) => oklch(L, 0.15, HUES[i]);
  let body = `<rect width="64" height="64" fill="${oklch(0.9, 0.05, HUES[bgI])}"/>`;
  body += `<circle cx="${A[0]}" cy="${A[1]}" r="${big}" fill="${fill(aI, 0.64)}"/>`;
  const [x, y] = B;
  const f = fill(bI, 0.42);
  const rot = `transform="rotate(${turn} ${x} ${y})"`;
  if (kind === 0) body += `<rect x="${x - size}" y="${y - size}" width="${2 * size}" height="${2 * size}" fill="${f}" ${rot}/>`;
  if (kind === 1) body += `<path d="M${x} ${y - size * 1.2}L${r1(x + size * 1.1)} ${r1(y + size * 0.8)}L${r1(x - size * 1.1)} ${r1(y + size * 0.8)}z" fill="${f}" ${rot}/>`;
  if (kind === 2) body += `<path d="M${x - size * 1.1} ${y}A${size * 1.1} ${size * 1.1} 0 0 1 ${x + size * 1.1} ${y}z" fill="${f}" ${rot}/>`;
  if (kind === 3) body += `<circle cx="${x}" cy="${y}" r="${size * 0.85}" fill="none" stroke="${f}" stroke-width="${r1(size * 0.45)}"/>`;
  const c = fill(cI, 0.78);
  if (accent === 0) body += `<circle cx="${C[0]}" cy="${C[1]}" r="5" fill="${c}"/>`;
  if (accent === 1) body += `<rect x="${C[0] - 11}" y="${C[1] - 2.5}" width="22" height="5" rx="2.5" fill="${c}" transform="rotate(${(turn + 45) % 180} ${C[0]} ${C[1]})"/>`;
  return svg('0 0 64 64', body, 'shapes');
}

// ---- 6. animals: a head of one of twelve animals -------------------------

// Fur colours that animals have, and two that they do not.
const FUR = ['#c98a4b', '#8a5a3b', '#d9c3a0', '#7d7d7d', '#e9e4dc', '#3a3330', '#e07a3a', '#7aa6d9'];

/**
 * The head of a cat, a bear, a fox, a rabbit, a dog, a mouse, a panda, a
 * frog, an owl, a pig, a koala or a lion, in one of 8 fur colours (a
 * frog, pig, koala and lion have two colours of their own, a panda its
 * black and white), on one
 * of 12 background hues, with eyes (4), a mouth (3) and an extra (a bow,
 * a scarf, round glasses, or nothing in half of the cases). About 17
 * bits, and the animal itself is what one remembers.
 */
export function animal(seed) {
  const r = reader(seed);
  const kind = r.pick(12);
  // a frog, a pig, a koala and a lion have their own colours, the others any fur
  const OWN = { 7: ['#6db36a', '#4fa39a'], 9: ['#f4b4b0', '#e79c9c'], 10: ['#9b9b9f', '#7f8086'], 11: ['#d9a441', '#c98a4b'] };
  const fur = OWN[kind] ? OWN[kind][r.pick(2)] : r.item(FUR);
  const bgHue = r.pick(12);
  const eyes = r.pick(4);
  const mouth = r.pick(3);
  const extra = r.pick(6); // 0 bow, 1 scarf, 2 glasses, else nothing
  const patch = r.pick(4); // 0, 1 none; 2 a patch around the left or right eye; 3 a blaze on the forehead
  const patchRight = r.pick(2);
  const bg = oklch(0.9, 0.06, HUES[bgHue]);
  const ink = '#2a2321';
  const light = '#f6efe6';
  const inner = '#f2a7a7';
  const cx = 32;
  const cy = 36;
  let back = '';
  let head = `<ellipse cx="${cx}" cy="${cy}" rx="19" ry="17" fill="${fur}"/>`;
  let over = '';
  switch (kind) {
    case 0: // cat
      back = `<path d="M15 30L17 10L29 21zM49 30L47 10L35 21z" fill="${fur}"/><path d="M18.5 25L19.5 15L26 21zM45.5 25L44.5 15L38 21z" fill="${inner}"/>`;
      over = `<path d="M14 40h8M14 44l8 -2M50 40h-8M50 44l-8 -2" stroke="${ink}" stroke-width="0.8" stroke-linecap="round" opacity="0.6"/>`;
      break;
    case 1: // bear
      back = `<circle cx="17" cy="21" r="7" fill="${fur}"/><circle cx="47" cy="21" r="7" fill="${fur}"/><circle cx="17" cy="21" r="3.5" fill="${inner}" opacity="0.7"/><circle cx="47" cy="21" r="3.5" fill="${inner}" opacity="0.7"/>`;
      over = `<ellipse cx="${cx}" cy="${cy + 7}" rx="8" ry="6" fill="${light}"/>`;
      break;
    case 2: // fox
      back = `<path d="M14 32L13 8L30 22zM50 32L51 8L34 22z" fill="${fur}"/><path d="M16.5 26L16 14L25 22zM47.5 26L48 14L39 22z" fill="${ink}" opacity="0.75"/>`;
      head = `<path d="M13 30C13 20 22 19 32 19C42 19 51 20 51 30C51 40 40 52 32 54C24 52 13 40 13 30z" fill="${fur}"/>`;
      over = `<path d="M13 31C18 34 26 38 32 54C24 52 14 42 13 31zM51 31C46 34 38 38 32 54C40 52 50 42 51 31z" fill="${light}"/>`;
      break;
    case 3: // rabbit
      back = `<ellipse cx="24" cy="13" rx="5" ry="13" fill="${fur}" transform="rotate(-10 24 13)"/><ellipse cx="40" cy="13" rx="5" ry="13" fill="${fur}" transform="rotate(10 40 13)"/><ellipse cx="24" cy="13" rx="2.4" ry="9" fill="${inner}" transform="rotate(-10 24 13)"/><ellipse cx="40" cy="13" rx="2.4" ry="9" fill="${inner}" transform="rotate(10 40 13)"/>`;
      head = `<ellipse cx="${cx}" cy="${cy + 2}" rx="17" ry="16" fill="${fur}"/>`;
      break;
    case 4: // dog
      head = `<ellipse cx="${cx}" cy="${cy}" rx="17" ry="17" fill="${fur}"/>`;
      over = `<path d="M15 24C8 26 7 40 11 46C15 46 18 38 19 28z" fill="${ink}" opacity="0.55"/><path d="M49 24C56 26 57 40 53 46C49 46 46 38 45 28z" fill="${ink}" opacity="0.55"/><ellipse cx="${cx}" cy="${cy + 8}" rx="9" ry="7" fill="${light}"/>`;
      break;
    case 5: // mouse
      back = `<circle cx="15" cy="22" r="10" fill="${fur}"/><circle cx="49" cy="22" r="10" fill="${fur}"/><circle cx="15" cy="22" r="6" fill="${inner}"/><circle cx="49" cy="22" r="6" fill="${inner}"/>`;
      head = `<ellipse cx="${cx}" cy="${cy + 1}" rx="16" ry="15" fill="${fur}"/>`;
      break;
    case 6: // panda (its own colours)
      back = `<circle cx="17" cy="21" r="6.5" fill="${ink}"/><circle cx="47" cy="21" r="6.5" fill="${ink}"/>`;
      head = `<ellipse cx="${cx}" cy="${cy}" rx="19" ry="17" fill="#f7f4ef"/>`;
      over = `<ellipse cx="24.5" cy="${cy - 1}" rx="5" ry="6.5" fill="${ink}" transform="rotate(-25 24.5 ${cy - 1})"/><ellipse cx="39.5" cy="${cy - 1}" rx="5" ry="6.5" fill="${ink}" transform="rotate(25 39.5 ${cy - 1})"/>`;
      break;
    case 7: // frog: eyes on top of the head
      back = `<circle cx="22" cy="23" r="7.5" fill="${fur}"/><circle cx="42" cy="23" r="7.5" fill="${fur}"/>`;
      head = `<ellipse cx="${cx}" cy="${cy + 2}" rx="20" ry="15" fill="${fur}"/>`;
      break;
    case 8: // owl: ear tufts, pale discs round the eyes, a beak
      back = `<path d="M14 26L15 12L25 21zM50 26L49 12L39 21z" fill="${fur}"/>`;
      head = `<ellipse cx="${cx}" cy="${cy}" rx="19" ry="18" fill="${fur}"/>`;
      over = `<circle cx="24.5" cy="${cy - 1}" r="7.2" fill="${light}"/><circle cx="39.5" cy="${cy - 1}" r="7.2" fill="${light}"/>`;
      break;
    case 9: // pig: ears folded forward, a snout
      back = `<path d="M15 28L16 13L28 21zM49 28L48 13L36 21z" fill="${fur}"/>`;
      over = `<path d="M17 24L18 16L25 21zM47 24L46 16L39 21z" fill="${ink}" opacity="0.12"/>`;
      break;
    case 10: // koala: big round fluffy ears
      back = `<circle cx="14" cy="24" r="10" fill="${fur}"/><circle cx="50" cy="24" r="10" fill="${fur}"/><circle cx="14" cy="24" r="6" fill="${light}" opacity="0.9"/><circle cx="50" cy="24" r="6" fill="${light}" opacity="0.9"/>`;
      head = `<ellipse cx="${cx}" cy="${cy + 1}" rx="17" ry="16" fill="${fur}"/>`;
      break;
    default: // lion: a mane round the face
      back = `<circle cx="${cx}" cy="${cy}" r="25" fill="${fur}"/><circle cx="${cx}" cy="${cy}" r="25" fill="${ink}" opacity="0.32"/><circle cx="19" cy="22" r="5" fill="${fur}"/><circle cx="45" cy="22" r="5" fill="${fur}"/>`;
      head = `<ellipse cx="${cx}" cy="${cy + 1}" rx="17" ry="16" fill="${fur}"/>`;
      over = `<ellipse cx="${cx}" cy="${cy + 8}" rx="7.5" ry="5.5" fill="${light}" opacity="0.8"/>`;
      break;
  }
  // a mark on the fur (not on a panda, which has its own, or a frog)
  const marked = kind !== 6 && kind !== 7 && kind !== 8;
  if (marked && patch === 2) over += `<ellipse cx="${patchRight ? 39.5 : 24.5}" cy="${cy - 1}" rx="6.5" ry="7" fill="${contrast(fur, ink) < 3 ? light : ink}" opacity="0.28"/>`;
  if (marked && patch === 3) over += `<path d="M${cx - 3} ${cy - 15}Q${cx} ${cy - 19} ${cx + 3} ${cy - 15}L${cx + 1.5} ${cy - 3}Q${cx} ${cy - 1} ${cx - 1.5} ${cy - 3}z" fill="${light}" opacity="0.85"/>`;
  // the eyes: a frog's sit on its bumps, everyone else's in the face
  const ey = kind === 7 ? 23 : cy - 1;
  const ex = kind === 7 ? [22, 42] : [24.5, 39.5];
  // on dark fur the eyes get whites and the nose and mouth are drawn light
  const darkFur = kind !== 6 && contrast(fur, ink) < 3;
  const white = kind === 6 || kind === 7 || kind === 8 || darkFur;
  const line = darkFur ? light : ink;
  let face = '';
  if (white) face += ex.map((x) => `<circle cx="${x}" cy="${ey}" r="3.6" fill="#fff"/>`).join('');
  switch (eyes) {
    case 0: face += ex.map((x) => `<circle cx="${x}" cy="${ey}" r="2.2" fill="${ink}"/><circle cx="${x + 0.8}" cy="${ey - 0.8}" r="0.7" fill="#fff"/>`).join(''); break;
    case 1: face += ex.map((x) => `<path d="M${x - 2.4} ${ey + 0.8}Q${x} ${ey - 2.4} ${x + 2.4} ${ey + 0.8}" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/>`).join(''); break;
    case 2: face += ex.map((x) => `<ellipse cx="${x}" cy="${ey}" rx="1.5" ry="2.4" fill="${ink}"/>`).join(''); break;
    default: face += ex.map((x) => `<circle cx="${x}" cy="${ey}" r="2.8" fill="${ink}"/><circle cx="${x + 1}" cy="${ey - 1}" r="1" fill="#fff"/>`).join(''); break;
  }
  // the nose and the mouth
  const ny = kind === 7 ? cy + 2 : cy + 5;
  if (kind === 8) face += `<path d="M${cx - 2.6} ${ny - 3}h5.2l-2.6 5z" fill="#e3a03c" stroke="#e3a03c" stroke-width="0.8" stroke-linejoin="round"/>`;
  else if (kind === 9) face += `<ellipse cx="${cx}" cy="${ny}" rx="5.5" ry="4" fill="${ink}" opacity="0.18"/><ellipse cx="${cx - 2}" cy="${ny}" rx="1" ry="1.5" fill="${ink}" opacity="0.7"/><ellipse cx="${cx + 2}" cy="${ny}" rx="1" ry="1.5" fill="${ink}" opacity="0.7"/>`;
  else if (kind === 10) face += `<ellipse cx="${cx}" cy="${ny - 1}" rx="3.6" ry="5" fill="${ink}"/>`;
  else if (kind !== 7) face += `<path d="M${cx - 2.6} ${ny - 1}h5.2l-2.6 3z" fill="${line}" stroke="${line}" stroke-width="0.8" stroke-linejoin="round"/>`;
  const my = ny + (kind === 9 || kind === 10 ? 5 : 3);
  // an owl has a beak and no mouth
  if (kind !== 8) switch (mouth) {
    case 0: face += `<path d="M${cx - 4} ${my}q2 2.4 4 0q2 2.4 4 0" fill="none" stroke="${line}" stroke-width="1.2" stroke-linecap="round"/>`; break;
    case 1: face += `<path d="M${cx - 3.5} ${my - 0.5}Q${cx} ${my + 4.5} ${cx + 3.5} ${my - 0.5}z" fill="${line}"/>`; break;
    default: face += `<path d="M${cx - (kind === 7 ? 9 : 3)} ${my}Q${cx} ${my + (kind === 7 ? 5 : 2.5)} ${cx + (kind === 7 ? 9 : 3)} ${my}" fill="none" stroke="${line}" stroke-width="1.2" stroke-linecap="round"/>`; break;
  }
  face += `<ellipse cx="${ex[0] - 4}" cy="${ey + 6}" rx="2.4" ry="1.4" fill="#ef8a8a" opacity="0.5"/><ellipse cx="${ex[1] + 4}" cy="${ey + 6}" rx="2.4" ry="1.4" fill="#ef8a8a" opacity="0.5"/>`;
  let acc = '';
  const accent = oklch(0.6, 0.16, HUES[(bgHue + 6) % 12]);
  if (extra === 0) acc = `<path d="M${cx + 6} 20l7 -5v10zM${cx + 6} 20l-7 -5v10z" fill="${accent}"/><circle cx="${cx + 6}" cy="20" r="2" fill="${accent}"/>`;
  if (extra === 1) acc = `<path d="M14 52Q32 60 50 52L52 58Q32 66 12 58z" fill="${accent}"/>`;
  if (extra === 2) acc = ex.map((x) => `<circle cx="${x}" cy="${ey}" r="5" fill="none" stroke="${ink}" stroke-width="1.2"/>`).join('') + `<path d="M${ex[0] + 5} ${ey}h${ex[1] - ex[0] - 10}" stroke="${ink}" stroke-width="1.2"/>`;
  return svg('2 2 60 60', `<rect width="64" height="64" fill="${bg}"/>${back}${head}${over}${face}${acc}`, 'animal');
}

// ---- 7. emoji: one of the system's own emoji on a colour --------------------

// Animals, plants and things that read well small, all in Unicode 6–9
// (every system since about 2016 has them). No faces, hands or flags:
// they carry skin tones, gestures and politics.
const EMOJI = [...'🐶🐱🐭🐹🐰🦊🐻🐼🐨🐯🦁🐮🐷🐸🐵🐔🐧🐦🐤🦆🦉🐴🦄🐝🐛🦋🐌🐞🐢🐍🦎🐙🦑🦀🐠🐟🐡🐬🐳🐊🐘🦏🐪🐫🦔🌵🌲🌴🌻🌷🍀🍁🍄🌙⭐🌈🔥💧🍎🍐🍊🍋🍉🍇🍓🍒🍑🍍🥝🥑🌽🥕🍩🍪🎈🎁🎲🎸🚀⛵🚲⚓🔔💎'];

/**
 * One emoji from a list of 84 on one of 12 pale colours: about 10 bits,
 * the least of all, and drawn by the system's emoji font, so the same key
 * looks different on an iPhone, on Android and on Windows. Shown for
 * comparison: next to no code, and everyone can name what they see.
 */
export function emoji(seed) {
  const r = reader(seed);
  const e = r.item(EMOJI);
  const bg = oklch(0.9, 0.07, r.item(HUES));
  return svg('0 0 64 64', `<rect width="64" height="64" fill="${bg}"/><text x="32" y="34" font-size="36" text-anchor="middle" dominant-baseline="central">${e}</text>`, 'emoji');
}

// ---- 8. sprite: a little pixel person, head to feet -------------------------

// The left half of a 12x12 sprite, mirrored around its middle. H hair,
// S skin, E eye, M mouth, T shirt, U the shirt's second colour, P trousers,
// B shoes, C a hat, G glasses, '.' nothing. Rows 0–3 are the hair, which
// the styles below replace.
const SPRITE_BODY = [
  '......',
  '...HHH',
  '..HHHH',
  '..HSSS',
  '..SESS',
  '..SSSM',
  '.....S',
  '.TTTTT',
  'STTTTT',
  'STTTTT',
  '..PPP.',
  '.BBB..',
];
const SPRITE_HAIR = [
  { 1: '...HHH', 2: '..HHHH', 3: '..HSSS' }, // short
  { 1: '...HHH', 2: '..HHHH', 3: '.HHSSS', 4: '.HSESS', 5: '.HSSSM' }, // long
  { 0: '..H.H.', 1: '..HHHH', 2: '..HHHH', 3: '..HSSS' }, // spiky
  { 0: '....HH', 1: '...HHH', 2: '..HHHH', 3: '..HSSS' }, // a bun
  { 1: '......', 2: '...SSS', 3: '..SSSS' }, // bald
  { 1: '...HHH', 2: '..HHHH', 3: '..HHHH', 4: '..SESS' }, // a fringe
];

/**
 * A little person in pixels, head to feet, on a 12x12 grid mirrored in
 * the middle: 6 hair styles in 8 colours (two of them not natural), 6 skin
 * tones, a shirt in one of 12 hues, plain, striped or with a collar,
 * trousers in 4 colours, and a hat or glasses in a third of the cases each,
 * on one of 12 pale backgrounds. The pixel style and the people of the
 * author's idea in one.
 */
export function sprite(seed, { bust = false } = {}) {
  const r = reader(seed);
  const hair = r.pick(SPRITE_HAIR.length);
  const hairColour = r.item(HAIR);
  const skin = r.item(SKIN);
  const shirtHue = r.pick(12);
  const pattern = r.pick(3); // plain, striped, a collar
  const trousers = ['#2f3b52', '#4a4a4a', '#6b4a2f', '#355f4b'][r.pick(4)];
  const extra = r.pick(3); // nothing, a hat, glasses
  const bgHue = (shirtHue + 3 + r.pick(7)) % 12; // never the shirt's own hue
  const shirt = oklch(0.62, 0.15, HUES[shirtHue]);
  const second = oklch(0.85, 0.08, HUES[shirtHue]);
  const hat = oklch(0.5, 0.13, HUES[(shirtHue + 6) % 12]);
  const ink = '#2a2321';
  const rows = SPRITE_BODY.map((row, i) => SPRITE_HAIR[hair][i] ?? row);
  // a bald head keeps its eyes and mouth where the others have them
  if (extra === 1) Object.assign(rows, { 0: '......', 1: '...CCC', 2: '.CCCCC' });
  if (extra === 2) rows[4] = rows[4].slice(0, 2) + 'GEGG';
  if (pattern === 1) rows[8] = 'SUUUUU';
  if (pattern === 2) rows[7] = '.TTTUU';
  const fill = { H: hairColour, S: skin, E: ink, M: ink, T: shirt, U: second, P: trousers, B: ink, C: hat, G: '#9fb6c8' };
  // whole rows as runs of one colour, so a sprite is a few dozen rects
  let body = '';
  rows.forEach((half, y) => {
    const row = half + [...half].reverse().join('');
    for (let x = 0; x < 12;) {
      const c = row[x];
      let w = 1;
      while (row[x + w] === c) w++;
      if (fill[c]) body += `<rect x="${x}" y="${y}" width="${w}" height="1" fill="${fill[c]}"/>`;
      x += w;
    }
  });
  const bg = oklch(0.92, 0.05, HUES[bgHue]);
  // crispEdges keeps the pixels sharp at every size
  // the bust: the same person from the shoulders up, so the face is twice
  // as large in a small avatar
  const view = bust ? '0.5 -0.5 11 11' : '-2 -1.5 16 16';
  return svg(view, `<rect x="-2" y="-1.5" width="16" height="16" fill="${bg}"/><g shape-rendering="crispEdges">${body}</g>`, bust ? 'sprite bust' : 'sprite');
}

/** The sprite from the shoulders up: the same person as sprite(). */
export const spriteBust = (seed) => sprite(seed, { bust: true });

// ---- 9. group: three people from one group key -----------------------------

/**
 * A group's picture: three people from `person`, two behind and one in
 * front, on one background. Each person reads its own part of the seed
 * (the seed turned by 0, 11 and 22 bytes), which is enough for a
 * prototype; a client would derive three seeds with labelled hashes
 * ("freesia/avatar/v1/group/0" …). The front one is also the group's
 * own picture at the smallest sizes, where three faces cannot be told
 * apart.
 */
export function group(seed) {
  const turn = (n) => Uint8Array.from(seed, (_, i) => seed[(i + n) % seed.length]);
  const one = (n) => person(turn(n), { bare: true }).replace(/^<svg[^>]*>|<\/svg>$/g, '');
  const bg = oklch(0.9, 0.05, HUES[reader(turn(5)).pick(12)]);
  // each person is a 64x64 drawing placed and scaled in a 64x64 frame
  const place = (n, x, y, k) => `<g transform="translate(${x} ${y}) scale(${k})">${one(n)}</g>`;
  return svg('0 0 64 64', `<rect width="64" height="64" fill="${bg}"/>`
    + place(11, -8, 10, 0.62) + place(22, 32, 10, 0.62) + place(0, 10, 16, 0.75), 'group');
}

export const STYLES = { pixels, quilt, person, creature, shapes, animal, emoji, sprite, spriteBust, group };
