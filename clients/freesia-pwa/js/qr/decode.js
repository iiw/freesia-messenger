// QR code decoder for camera frames, used where the browser has no
// BarcodeDetector. Our own code: binarisation, finder and alignment
// patterns, perspective sampling, format and version information,
// Reed-Solomon error correction and the bit stream.
//
// decodeQR({data, width, height}) takes RGBA pixels and returns the bytes
// of the code, or null. Only the bytes matter: the protocol reads a key
// as UTF-8 whatever character set the code announces.

import {
  blockLayout, formatCode, functionModules, GF_EXP, GF_LOG, gfMul, maskBit, versionCode,
} from './encode.js';

// --- Binarisation: a local threshold over blocks of 8×8 pixels ---

function luminance(img) {
  const { data, width, height } = img;
  const out = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    out[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  }
  return out;
}

function binarize(lum, w, h) {
  const B = 8;
  const bw = Math.ceil(w / B), bh = Math.ceil(h / B);
  const avg = new Float32Array(bw * bh);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let sum = 0, n = 0, min = 255, max = 0;
      for (let y = by * B; y < Math.min(h, by * B + B); y++) {
        for (let x = bx * B; x < Math.min(w, bx * B + B); x++) {
          const v = lum[y * w + x];
          sum += v;
          n++;
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
      let a = sum / n;
      if (max - min <= 24) {
        // A flat block: take it as light unless its neighbours say dark.
        a = min / 2;
        if (by > 0 && bx > 0) {
          const nb = (avg[(by - 1) * bw + bx] + 2 * avg[by * bw + bx - 1] + avg[(by - 1) * bw + bx - 1]) / 4;
          if (min < nb) a = nb;
        }
      }
      avg[by * bw + bx] = a;
    }
  }
  const out = new Uint8Array(w * h);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let sum = 0, n = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const yy = Math.min(bh - 1, Math.max(0, by + dy)), xx = Math.min(bw - 1, Math.max(0, bx + dx));
          sum += avg[yy * bw + xx];
          n++;
        }
      }
      const t = sum / n;
      for (let y = by * B; y < Math.min(h, by * B + B); y++) {
        for (let x = bx * B; x < Math.min(w, bx * B + B); x++) out[y * w + x] = lum[y * w + x] <= t ? 1 : 0;
      }
    }
  }
  return out;
}

// --- Finder patterns ---

class Bits {
  constructor(bits, w, h) {
    this.bits = bits;
    this.w = w;
    this.h = h;
  }

  dark(x, y) {
    return x >= 0 && y >= 0 && x < this.w && y < this.h && this.bits[y * this.w + x] === 1;
  }
}

function crossRatio(c) {
  let total = 0;
  for (const v of c) {
    if (v === 0) return false;
    total += v;
  }
  if (total < 7) return false;
  const m = total / 7, v = m / 2;
  return Math.abs(m - c[0]) < v && Math.abs(m - c[1]) < v && Math.abs(3 * m - c[2]) < 3 * v &&
    Math.abs(m - c[3]) < v && Math.abs(m - c[4]) < v;
}

const centerFromEnd = (c, end) => end - c[4] - c[3] - c[2] / 2;

// Counts the 1:1:3:1:1 runs along a line through (x, y) in direction
// (dx, dy) and returns the centre offset, or NaN.
function crossCheck(img, x, y, dx, dy, maxCount, originalTotal) {
  const c = [0, 0, 0, 0, 0];
  let i = 0;
  const at = (k) => img.dark(Math.round(x + dx * k), Math.round(y + dy * k));
  const inside = (k) => {
    const xx = Math.round(x + dx * k), yy = Math.round(y + dy * k);
    return xx >= 0 && yy >= 0 && xx < img.w && yy < img.h;
  };
  while (inside(i) && at(i)) { c[2]++; i--; }
  if (!inside(i)) return NaN;
  while (inside(i) && !at(i) && c[1] <= maxCount) { c[1]++; i--; }
  if (!inside(i) || c[1] > maxCount) return NaN;
  while (inside(i) && at(i) && c[0] <= maxCount) { c[0]++; i--; }
  if (c[0] > maxCount) return NaN;
  i = 1;
  while (inside(i) && at(i)) { c[2]++; i++; }
  if (!inside(i)) return NaN;
  while (inside(i) && !at(i) && c[3] < maxCount) { c[3]++; i++; }
  if (!inside(i) || c[3] >= maxCount) return NaN;
  while (inside(i) && at(i) && c[4] < maxCount) { c[4]++; i++; }
  if (c[4] >= maxCount) return NaN;
  const total = c[0] + c[1] + c[2] + c[3] + c[4];
  if (5 * Math.abs(total - originalTotal) >= 2 * originalTotal) return NaN;
  return crossRatio(c) ? centerFromEnd(c, i) : NaN;
}

function findFinders(img) {
  const centers = [];
  const handle = (c, y, end) => {
    const total = c[0] + c[1] + c[2] + c[3] + c[4];
    let cx = centerFromEnd(c, end);
    const offY = crossCheck(img, Math.floor(cx), y, 0, 1, c[2], total);
    if (Number.isNaN(offY)) return false;
    const cy = y + offY;
    const offX = crossCheck(img, Math.floor(cx), Math.floor(cy), 1, 0, c[2], total);
    if (Number.isNaN(offX)) return false;
    cx = Math.floor(cx) + offX;
    const size = total / 7;
    for (const p of centers) {
      if (Math.abs(cy - p.y) <= size && Math.abs(cx - p.x) <= size &&
          (Math.abs(size - p.size) <= 1 || Math.abs(size - p.size) <= p.size)) {
        const n = p.count + 1;
        p.x = (p.x * p.count + cx) / n;
        p.y = (p.y * p.count + cy) / n;
        p.size = (p.size * p.count + size) / n;
        p.count = n;
        return true;
      }
    }
    centers.push({ x: cx, y: cy, size, count: 1 });
    return true;
  };
  for (let y = 0; y < img.h; y++) {
    const c = [0, 0, 0, 0, 0];
    let state = 0;
    for (let x = 0; x < img.w; x++) {
      if (img.dark(x, y)) {
        if (state & 1) state++;
        c[state]++;
      } else if (!(state & 1)) {
        if (state === 4) {
          if (crossRatio(c) && handle(c, y, x)) {
            c.fill(0);
            state = 0;
          } else {
            c[0] = c[2]; c[1] = c[3]; c[2] = c[4]; c[3] = 1; c[4] = 0;
            state = 3;
          }
        } else {
          c[++state]++;
        }
      } else {
        c[state]++;
      }
    }
    if (crossRatio(c)) handle(c, y, img.w);
  }
  return centers;
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// The three finder patterns, as top-left, top-right and bottom-left.
function pickThree(centers) {
  let cands = centers.filter((c) => c.count >= 2);
  if (cands.length < 3) cands = centers.slice();
  cands.sort((a, b) => b.count - a.count);
  cands = cands.slice(0, 10);
  let best = null, bestScore = Infinity;
  for (let i = 0; i < cands.length; i++) {
    for (let j = i + 1; j < cands.length; j++) {
      for (let k = j + 1; k < cands.length; k++) {
        const t = [cands[i], cands[j], cands[k]];
        const sizes = t.map((p) => p.size);
        if (Math.max(...sizes) / Math.min(...sizes) > 1.6) continue;
        const d = [dist(t[0], t[1]), dist(t[0], t[2]), dist(t[1], t[2])].sort((a, b) => a - b);
        if (d[0] < 7 * Math.min(...sizes)) continue;
        const score = Math.abs(d[2] * d[2] - d[0] * d[0] - d[1] * d[1]) / (d[2] * d[2]) + Math.abs(d[0] - d[1]) / d[1];
        if (score < bestScore) {
          bestScore = score;
          best = t;
        }
      }
    }
  }
  if (!best || bestScore > 0.6) return null;
  const [a, b, c] = best;
  const dab = dist(a, b), dac = dist(a, c), dbc = dist(b, c);
  let tl, p, q;
  if (dbc >= dab && dbc >= dac) [tl, p, q] = [a, b, c];
  else if (dac >= dab && dac >= dbc) [tl, p, q] = [b, a, c];
  else [tl, p, q] = [c, a, b];
  // In image coordinates (y down) the top-right lies clockwise from the
  // bottom-left as seen from the top-left.
  const cross = (p.x - tl.x) * (q.y - tl.y) - (p.y - tl.y) * (q.x - tl.x);
  return cross > 0 ? { tl, tr: p, bl: q } : { tl, tr: q, bl: p };
}

// Distance from (x0, y0) along the line toward (x1, y1) to the outer edge
// of a dark-light-dark run: 3.5 modules from a finder's centre.
function runToEdge(img, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len === 0) return NaN;
  const ux = dx / len, uy = dy / len;
  let state = 0;
  for (let t = 0; t < len * 2; t += 0.5) {
    const dark = img.dark(Math.round(x0 + ux * t), Math.round(y0 + uy * t));
    if (state === 0 && !dark) state = 1;
    else if (state === 1 && dark) state = 2;
    else if (state === 2 && !dark) return t;
    if (x0 + ux * t < -1 || y0 + uy * t < -1 || x0 + ux * t > img.w || y0 + uy * t > img.h) {
      return state === 2 ? t : NaN;
    }
  }
  return NaN;
}

function moduleSizeAlong(img, a, b) {
  const one = runToEdge(img, a.x, a.y, b.x, b.y);
  const other = runToEdge(img, a.x, a.y, 2 * a.x - b.x, 2 * a.y - b.y);
  const back = runToEdge(img, b.x, b.y, a.x, a.y);
  const backOther = runToEdge(img, b.x, b.y, 2 * b.x - a.x, 2 * b.y - a.y);
  const parts = [one + other, back + backOther].filter((v) => !Number.isNaN(v));
  if (parts.length === 0) return NaN;
  return parts.reduce((s, v) => s + v, 0) / parts.length / 7;
}

// --- Perspective transform (3×3 matrices, column vectors) ---

function squareToQuad(x0, y0, x1, y1, x2, y2, x3, y3) {
  const dx3 = x0 - x1 + x2 - x3, dy3 = y0 - y1 + y2 - y3;
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    return [[x1 - x0, x2 - x1, x0], [y1 - y0, y2 - y1, y0], [0, 0, 1]];
  }
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
  const den = dx1 * dy2 - dx2 * dy1;
  const a13 = (dx3 * dy2 - dx2 * dy3) / den;
  const a23 = (dx1 * dy3 - dx3 * dy1) / den;
  return [
    [x1 - x0 + a13 * x1, x3 - x0 + a23 * x3, x0],
    [y1 - y0 + a13 * y1, y3 - y0 + a23 * y3, y0],
    [a13, a23, 1],
  ];
}

function adjugate(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  return [
    [e * i - f * h, c * h - b * i, b * f - c * e],
    [f * g - d * i, a * i - c * g, c * d - a * f],
    [d * h - e * g, b * g - a * h, a * e - b * d],
  ];
}

function mul(p, q) {
  const r = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) r[i][j] += p[i][k] * q[k][j];
  return r;
}

function quadToQuad(src, dst) {
  const s = squareToQuad(...src.flatMap((p) => [p.x, p.y]));
  const d = squareToQuad(...dst.flatMap((p) => [p.x, p.y]));
  return mul(d, adjugate(s));
}

function apply(m, x, y) {
  const w = m[2][0] * x + m[2][1] * y + m[2][2];
  return { x: (m[0][0] * x + m[0][1] * y + m[0][2]) / w, y: (m[1][0] * x + m[1][1] * y + m[1][2]) / w };
}

// --- Sampling ---

// Samples a dim×dim grid with the finder centres and `br`, the centre of
// the bottom-right alignment pattern (`aligned`) or the corner where a
// fourth finder pattern would be.
function sample(img, f, dim, br, aligned) {
  const src = [
    { x: 3.5, y: 3.5 }, { x: dim - 3.5, y: 3.5 },
    aligned ? { x: dim - 6.5, y: dim - 6.5 } : { x: dim - 3.5, y: dim - 3.5 },
    { x: 3.5, y: dim - 3.5 },
  ];
  const m = quadToQuad(src, [f.tl, f.tr, br, f.bl]);
  const grid = [];
  for (let y = 0; y < dim; y++) {
    const row = [];
    for (let x = 0; x < dim; x++) {
      const p = apply(m, x + 0.5, y + 0.5);
      row.push(img.dark(Math.floor(p.x), Math.floor(p.y)));
    }
    grid.push(row);
  }
  return grid;
}

// Positions to try for the bottom-right corner: the parallelogram guess,
// then points around it, nearest first, half a module apart. Perspective
// moves the corner by several modules from the guess.
function cornerCandidates(f, dim) {
  const ux = (f.tr.x - f.tl.x) / (dim - 7), uy = (f.tr.y - f.tl.y) / (dim - 7);
  const vx = (f.bl.x - f.tl.x) / (dim - 7), vy = (f.bl.y - f.tl.y) / (dim - 7);
  const bx = f.tr.x + f.bl.x - f.tl.x, by = f.tr.y + f.bl.y - f.tl.y;
  const reach = Math.max(6, Math.round(dim * 0.4));
  const offsets = [];
  for (let j = -reach; j <= reach; j++) for (let i = -reach; i <= reach; i++) offsets.push([i / 2, j / 2]);
  offsets.sort((a, b) => a[0] * a[0] + a[1] * a[1] - b[0] * b[0] - b[1] * b[1]);
  return offsets.map(([i, j]) => ({ x: bx + ux * i + vx * j, y: by + uy * i + vy * j }));
}

const ALIGN = [
  [1, 1, 1, 1, 1], [1, 0, 0, 0, 1], [1, 0, 1, 0, 1], [1, 0, 0, 0, 1], [1, 1, 1, 1, 1],
];

// How well the modules of a grid mapped through `m` match the fixed
// patterns near the bottom-right: the alignment pattern from version 2 on,
// and the timing patterns (which every version has) otherwise.
function fitness(img, m, dim) {
  const at = (x, y) => {
    const p = apply(m, x + 0.5, y + 0.5);
    return img.dark(Math.floor(p.x), Math.floor(p.y));
  };
  let score = 0;
  if (dim > 21) {
    const c = dim - 7;
    for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) if (at(c - 2 + i, c - 2 + j) === (ALIGN[j][i] === 1)) score++;
  }
  // The timing patterns run between the finders; their far half is the
  // part a wrong corner bends most.
  for (let k = Math.floor(dim / 2); k < dim - 8; k++) {
    if (at(k, 6) === (k % 2 === 0)) score++;
    if (at(6, k) === (k % 2 === 0)) score++;
  }
  // The separator column and row next to the top-right and bottom-left
  // finders are light.
  for (let k = 0; k < 8; k++) {
    if (!at(dim - 8, k)) score++;
    if (!at(k, dim - 8)) score++;
  }
  return score;
}

const SRC_CORNER = (dim) => [
  { x: 3.5, y: 3.5 }, { x: dim - 3.5, y: 3.5 }, { x: dim - 3.5, y: dim - 3.5 }, { x: 3.5, y: dim - 3.5 },
];

// --- Decoding a module grid ---

const popcount = (x) => { let n = 0; while (x) { n += x & 1; x >>>= 1; } return n; };

const FORMATS = [];
for (const level of ['L', 'M', 'Q', 'H']) for (let mask = 0; mask < 8; mask++) FORMATS.push({ level, mask, code: formatCode(level, mask) });

function readFormat(g) {
  const s = g.length;
  const bit = (x, y) => (g[y][x] ? 1 : 0);
  let a = 0, b = 0;
  for (let i = 0; i <= 5; i++) a |= bit(8, i) << i;
  a |= bit(8, 7) << 6;
  a |= bit(8, 8) << 7;
  a |= bit(7, 8) << 8;
  for (let i = 9; i < 15; i++) a |= bit(14 - i, 8) << i;
  for (let i = 0; i < 8; i++) b |= bit(s - 1 - i, 8) << i;
  for (let i = 8; i < 15; i++) b |= bit(8, s - 15 + i) << i;
  let best = null, bestD = 4;
  for (const f of FORMATS) {
    const d = Math.min(popcount(f.code ^ a), popcount(f.code ^ b));
    if (d < bestD) {
      bestD = d;
      best = f;
    }
  }
  return best;
}

function readVersion(g) {
  const s = g.length;
  let a = 0, b = 0;
  for (let i = 0; i < 18; i++) {
    const x = s - 11 + (i % 3), y = Math.floor(i / 3);
    if (g[y][x]) a |= 1 << i;
    if (g[x][y]) b |= 1 << i;
  }
  let best = 0, bestD = 4;
  for (let v = 7; v <= 40; v++) {
    const code = versionCode(v);
    const d = Math.min(popcount(code ^ a), popcount(code ^ b));
    if (d < bestD) {
      bestD = d;
      best = v;
    }
  }
  return best;
}

function gfDiv(a, b) {
  if (b === 0) throw new Error('division by zero');
  return a === 0 ? 0 : GF_EXP[(GF_LOG[a] + 255 - GF_LOG[b]) % 255];
}

function polyEval(p, x) {
  // p: coefficients from the lowest power.
  let y = 0;
  for (let i = p.length - 1; i >= 0; i--) y = gfMul(y, x) ^ p[i];
  return y;
}

/** Corrects a Reed-Solomon block in place; returns false if it cannot. */
function rsCorrect(msg, ecc) {
  const n = msg.length;
  const synd = new Array(ecc);
  let clean = true;
  for (let j = 0; j < ecc; j++) {
    let s = 0;
    for (let k = 0; k < n; k++) s = gfMul(s, GF_EXP[j]) ^ msg[k];
    synd[j] = s;
    if (s) clean = false;
  }
  if (clean) return true;
  // Berlekamp-Massey.
  let C = [1], B = [1], L = 0, m = 1, b = 1;
  for (let r = 0; r < ecc; r++) {
    let d = synd[r];
    for (let i = 1; i <= L; i++) d ^= gfMul(C[i] || 0, synd[r - i]);
    if (d === 0) {
      m++;
      continue;
    }
    const coef = gfDiv(d, b);
    const T = C.slice();
    const next = C.slice();
    for (let i = 0; i < B.length; i++) {
      while (next.length <= i + m) next.push(0);
      next[i + m] ^= gfMul(coef, B[i]);
    }
    C = next;
    if (2 * L <= r) {
      L = r + 1 - L;
      B = T;
      b = d;
      m = 1;
    } else {
      m++;
    }
  }
  if (2 * L > ecc) return false;
  const positions = [];
  for (let i = 0; i < n; i++) {
    if (polyEval(C, GF_EXP[(255 - i) % 255]) === 0) positions.push(i);
  }
  if (positions.length !== L) return false;
  // Omega = S(x)·Lambda(x) mod x^ecc; Lambda' keeps the odd terms.
  const omega = new Array(ecc).fill(0);
  for (let i = 0; i < ecc; i++) for (let j = 0; j < C.length && i + j < ecc; j++) omega[i + j] ^= gfMul(synd[i], C[j]);
  const deriv = [];
  for (let i = 1; i < C.length; i++) deriv.push(i % 2 === 1 ? C[i] : 0);
  for (const i of positions) {
    const X = GF_EXP[i % 255], Xinv = GF_EXP[(255 - i) % 255];
    const den = polyEval(deriv, Xinv);
    if (den === 0) return false;
    msg[n - 1 - i] ^= gfMul(X, gfDiv(polyEval(omega, Xinv), den));
  }
  for (let j = 0; j < ecc; j++) {
    let s = 0;
    for (let k = 0; k < n; k++) s = gfMul(s, GF_EXP[j]) ^ msg[k];
    if (s) return false;
  }
  return true;
}

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

function parseSegments(data, ver) {
  let pos = 0;
  const bits = data.length * 8;
  const read = (n) => {
    if (pos + n > bits) throw new Error('truncated');
    let v = 0;
    for (let i = 0; i < n; i++, pos++) v = (v << 1) | ((data[pos >>> 3] >>> (7 - (pos & 7))) & 1);
    return v;
  };
  const range = ver <= 9 ? 0 : ver <= 26 ? 1 : 2;
  const out = [];
  while (pos + 4 <= bits) {
    const mode = read(4);
    if (mode === 0) break;
    if (mode === 4) {
      const len = read([8, 16, 16][range]);
      for (let i = 0; i < len; i++) out.push(read(8));
    } else if (mode === 1) {
      let len = read([10, 12, 14][range]);
      for (; len >= 3; len -= 3) out.push(...String(read(10)).padStart(3, '0').split('').map((c) => c.charCodeAt(0)));
      if (len === 2) out.push(...String(read(7)).padStart(2, '0').split('').map((c) => c.charCodeAt(0)));
      if (len === 1) out.push(...String(read(4)).split('').map((c) => c.charCodeAt(0)));
    } else if (mode === 2) {
      let len = read([9, 11, 13][range]);
      for (; len >= 2; len -= 2) {
        const v = read(11);
        out.push(ALNUM.charCodeAt(Math.floor(v / 45)), ALNUM.charCodeAt(v % 45));
      }
      if (len === 1) out.push(ALNUM.charCodeAt(read(6)));
    } else if (mode === 7) {
      // ECI: the announced character set is ignored.
      const first = read(8);
      if ((first & 0xc0) === 0x80) read(8);
      else if ((first & 0xe0) === 0xc0) read(16);
    } else {
      throw new Error('unsupported mode');
    }
  }
  return new Uint8Array(out);
}

/** Decodes a grid of modules (rows of booleans). */
export function decodeModules(g) {
  const dim = g.length;
  if (dim < 21 || dim > 177 || (dim - 17) % 4 !== 0) return null;
  let ver = (dim - 17) / 4;
  if (ver >= 7) {
    const v = readVersion(g);
    if (v !== ver) return null;
  }
  const fmt = readFormat(g);
  if (!fmt) return null;
  const func = functionModules(ver);
  const raw = [];
  let cur = 0, nbits = 0;
  for (let right = dim - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < dim; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? dim - 1 - vert : vert;
        if (func[y][x]) continue;
        cur = (cur << 1) | ((g[y][x] !== maskBit(fmt.mask, x, y)) ? 1 : 0);
        if (++nbits === 8) {
          raw.push(cur);
          cur = 0;
          nbits = 0;
        }
      }
    }
  }
  const lay = blockLayout(ver, fmt.level);
  const blocks = [];
  for (let i = 0; i < lay.numBlocks; i++) blocks.push(new Array(lay.shortLen + 1).fill(0));
  let k = 0;
  for (let i = 0; i < lay.shortLen + 1; i++) {
    for (let j = 0; j < lay.numBlocks; j++) {
      if (i !== lay.shortLen - lay.eccLen || j >= lay.numShort) blocks[j][i] = raw[k++];
    }
  }
  const data = [];
  for (let j = 0; j < lay.numBlocks; j++) {
    let block = blocks[j];
    if (j < lay.numShort) block = block.slice(0, lay.shortLen - lay.eccLen).concat(block.slice(lay.shortLen - lay.eccLen + 1));
    if (!rsCorrect(block, lay.eccLen)) return null;
    data.push(...block.slice(0, block.length - lay.eccLen));
  }
  try {
    return parseSegments(Uint8Array.from(data), ver);
  } catch {
    return null;
  }
}

function transpose(g) {
  return g[0].map((_, x) => g.map((row) => row[x]));
}

function decodeGrid(g) {
  return decodeModules(g) || decodeModules(transpose(g));
}

/**
 * Decodes a QR code in an image.
 * @param {{data: Uint8ClampedArray, width: number, height: number}} imageData RGBA pixels
 * @returns {Uint8Array|null} the bytes of the code
 */
export function decodeQR(imageData) {
  const img = new Bits(binarize(luminance(imageData), imageData.width, imageData.height),
    imageData.width, imageData.height);
  const f = pickThree(findFinders(img));
  if (!f) return null;
  const sizes = [moduleSizeAlong(img, f.tl, f.tr), moduleSizeAlong(img, f.tl, f.bl)].filter((v) => !Number.isNaN(v));
  const moduleSize = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : (f.tl.size + f.tr.size + f.bl.size) / 3;
  let est = Math.round((dist(f.tl, f.tr) + dist(f.tl, f.bl)) / 2 / moduleSize) + 7;
  est = est - ((est - 17) % 4 + 4) % 4 + ((est - 17) % 4 >= 2 ? 4 : 0);
  const tried = new Set();
  for (const delta of [0, 4, -4, 8, -8]) {
    let dim = est + delta;
    if (dim < 21 || dim > 177 || tried.has(dim)) continue;
    if (dim >= 45) {
      // Version 7 and up carry their version: read it near the top-right
      // and bottom-left finders before trusting the estimate.
      const g = sample(img, f, dim, { x: f.tr.x + f.bl.x - f.tl.x, y: f.tr.y + f.bl.y - f.tl.y }, false);
      const v = readVersion(g) || readVersion(transpose(g));
      if (v) dim = 4 * v + 17;
      if (tried.has(dim)) continue;
    }
    tried.add(dim);
    const out = decodeDim(img, f, dim);
    if (out) return out;
  }
  return null;
}

function decodeDim(img, f, dim) {
  const scored = [];
  for (const br of cornerCandidates(f, dim)) {
    const m = quadToQuad(SRC_CORNER(dim), [f.tl, f.tr, br, f.bl]);
    scored.push({ br, score: fitness(img, m, dim) });
  }
  // Stable sort: among equal scores the candidate nearest the guess wins.
  scored.sort((a, b) => b.score - a.score);
  // Small codes have few fixed modules to score, so try more of them.
  for (const { br } of scored.slice(0, Math.max(12, Math.ceil(60000 / (dim * dim))))) {
    const out = decodeGrid(sample(img, f, dim, br, false));
    if (out) return out;
  }
  return null;
}

