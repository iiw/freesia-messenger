// Test vectors that freeze the avatar drawings (README, "Recommendation" 3).
//
//   node vectors.mjs          checks every style against vectors.json
//   node vectors.mjs --write  writes vectors.json from the current code
//
// Each vector is a made-up 32-byte key (bytes 0..31 plus a counter, not a
// real key), the seed derived from it with the labelled hash, and for each
// style the SHA-256 of the SVG string. A change in avatars.js that moves
// one stroke of one picture fails the check: everyone's pictures would
// change. A new design is a new label ("freesia/avatar/v2"), not an edit.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { seedFrom, STYLES } from './avatars.js';

const hex = (b) => Buffer.from(b).toString('hex');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const url = new URL('vectors.json', import.meta.url);

const vectors = [];
for (let n = 0; n < 8; n++) {
  const key = Uint8Array.from({ length: 32 }, (_, i) => (i + 37 * n) & 0xff);
  const seed = await seedFrom(key);
  const svg = {};
  for (const [name, draw] of Object.entries(STYLES)) svg[name] = sha(draw(seed));
  vectors.push({ key: hex(key), seed: hex(seed), svgSha256: svg });
}

if (process.argv.includes('--write')) {
  writeFileSync(url, JSON.stringify({ label: 'freesia/avatar/v1', vectors }, null, 2) + '\n');
  console.log(`wrote ${vectors.length} vectors for ${Object.keys(STYLES).length} styles`);
} else {
  const want = JSON.parse(readFileSync(url, 'utf8')).vectors;
  let bad = 0;
  want.forEach((v, i) => {
    if (v.seed !== vectors[i].seed) { bad++; console.log(`vector ${i}: seed differs`); }
    for (const [name, h] of Object.entries(v.svgSha256)) {
      if (vectors[i].svgSha256[name] !== h) { bad++; console.log(`vector ${i}: ${name} differs`); }
    }
  });
  console.log(bad ? `${bad} differences` : `all ${want.length} vectors match`);
  process.exitCode = bad ? 1 : 0;
}
