// How far apart the 12 hues of the prototypes stay for colour-blind eyes.
// Run: node cvd.mjs. Simulation: Machado, Oliveira and Fernandes (2009),
// severity 1.0, in linear RGB; distance: Euclidean in OKLab, where about
// 0.02 is taken as "just noticeable" (an approximation, not a standard).
import { oklch } from './avatars.js';
const HUES = Array.from({ length: 12 }, (_, i) => 15 + i * 30);
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const rgb = (hex) => [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255));
// Machado, Oliveira, Fernandes 2009, severity 1.0, linear RGB
const M = {
  normal: null,
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
  tritan: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
};
const mul = (m, v) => (m ? m.map((r) => Math.max(0, Math.min(1, r[0] * v[0] + r[1] * v[1] + r[2] * v[2]))) : v);
const oklab = ([r, g, b]) => {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
};
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
for (const [L, C, what] of [[0.9, 0.06, 'person background (0.9, 0.06)'], [0.9, 0.05, 'group background (0.9, 0.05)'], [0.7, 0.12, 'mid (0.7, 0.12)']]) {
  console.log(what);
  for (const [name, m] of Object.entries(M)) {
    const pts = HUES.map((h) => oklab(mul(m, rgb(oklch(L, C, h)))));
    let min = 9, close = 0, neigh = 0;
    for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) { const d = dist(pts[i], pts[j]); min = Math.min(min, d); if (d < 0.02) close++; }
    for (let i = 0; i < 12; i++) neigh += dist(pts[i], pts[(i + 1) % 12]);
    console.log(`  ${name.padEnd(7)} min ΔE ${min.toFixed(3)}  pairs under 0.02: ${String(close).padStart(2)} of 66  mean neighbour ΔE ${(neigh / 12).toFixed(3)}`);
  }
}
