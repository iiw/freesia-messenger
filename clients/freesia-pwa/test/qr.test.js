// Tests of the QR encoder and decoder: published constants, round trips
// through rendered images with rotation, perspective and noise, and error
// correction.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeQR, formatCode, versionCode, dataCodewords, alignmentPositions } from '../js/qr/encode.js';
import { decodeQR, decodeModules } from '../js/qr/decode.js';

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => (b ? new TextDecoder().decode(b) : null);

function text(len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(33 + ((i * 13 + len) % 90));
  return s;
}

// Renders a code into RGBA pixels: `angle` rotates it, `persp` tilts it
// with a projective map, `noise` adds grey noise. Deterministic.
function render(qr, { scale = 4, angle = 0, persp = 0, noise = 0, mirror = false } = {}) {
  let seed = 1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const n = (qr.size + 8) * scale;
  const w = Math.ceil(n * 1.6), h = w;
  const data = new Uint8ClampedArray(w * h * 4);
  const ca = Math.cos(angle), sa = Math.sin(angle);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - w / 2, dy = y - h / 2;
      let u = ca * dx + sa * dy, v = -sa * dx + ca * dy;
      const q = 1 - persp * (v / n);
      u /= q;
      v /= q;
      let mx = Math.floor((u + n / 2) / scale) - 4;
      const my = Math.floor((v + n / 2) / scale) - 4;
      if (mirror) mx = qr.size - 1 - mx;
      const dark = mx >= 0 && my >= 0 && mx < qr.size && my < qr.size && qr.modules[my][mx];
      const val = (dark ? 30 : 220) + (rnd() - 0.5) * noise + 30 * Math.sin(x / 50);
      const o = (y * w + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = val;
      data[o + 3] = 255;
    }
  }
  return { data, width: w, height: h };
}

test('format and version codes match ISO/IEC 18004', () => {
  // Level M, mask 0: 101010000010010 (Annex C).
  assert.equal(formatCode('M', 0), 0b101010000010010);
  // Level L, mask 0: 111011111000100.
  assert.equal(formatCode('L', 0), 0b111011111000100);
  // Version 7: 000111110010010100 (Annex D).
  assert.equal(versionCode(7), 0b000111110010010100);
});

test('capacities and alignment positions match the standard tables', () => {
  assert.equal(dataCodewords(1, 1), 16); // 1-M
  assert.equal(dataCodewords(10, 1), 216); // 10-M
  assert.equal(dataCodewords(40, 3), 1276); // 40-H
  assert.deepEqual(alignmentPositions(7), [6, 22, 38]);
  assert.deepEqual(alignmentPositions(32), [6, 34, 60, 86, 112, 138]);
  assert.deepEqual(alignmentPositions(40), [6, 30, 58, 86, 114, 142, 170]);
});

test('module grids round trip at every level', () => {
  for (const len of [1, 17, 100, 300, 1000, 2000]) {
    for (const level of ['L', 'M', 'Q', 'H']) {
      let qr;
      try {
        qr = encodeQR(enc(text(len)), level);
      } catch {
        continue; // too long for this level
      }
      assert.equal(dec(decodeModules(qr.modules)), text(len), `len ${len} level ${level}`);
    }
  }
});

test('errors within the correction capacity are fixed', () => {
  const qr = encodeQR(enc(text(170)), 'M');
  let seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < 25; i++) {
    const x = 9 + Math.floor(rnd() * (qr.size - 18)), y = 9 + Math.floor(rnd() * (qr.size - 18));
    qr.modules[y][x] = !qr.modules[y][x];
  }
  assert.equal(dec(decodeModules(qr.modules)), text(170));
});

test('images decode despite rotation, perspective, noise and mirroring', () => {
  const cases = [{}, { angle: 0.3 }, { angle: 1.2, noise: 60 }, { angle: 2.5 }, { persp: 0.2 },
    { angle: 0.7, persp: 0.15, noise: 40 }, { mirror: true }, { scale: 3, angle: 0.4 }];
  for (const len of [10, 50, 170, 250, 400]) {
    const qr = encodeQR(enc(text(len)), 'M');
    for (const c of cases) {
      assert.equal(dec(decodeQR(render(qr, c))), text(len), `version ${qr.version}, ${JSON.stringify(c)}`);
    }
  }
});

test('UTF-8 text survives', () => {
  const s = 'Freesia — фрезия — フリージア ✓';
  assert.equal(dec(decodeQR(render(encodeQR(enc(s))))), s);
});

test('an image without a code gives null', () => {
  const w = 320, h = 240;
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  assert.equal(decodeQR({ data, width: w, height: h }), null);
});
