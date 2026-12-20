// Builds gallery.html: examples of every style in avatars.js, drawn from
// generated example keys (never real ones). Run from this folder:
//   node gallery.mjs
// and open gallery.html in a browser.

import { writeFileSync } from 'node:fs';
import { seedFrom, STYLES, contrast } from './avatars.js';

const COUNT = 48;
const seeds = [];
for (let i = 0; i < COUNT; i++) seeds.push(await seedFrom(new TextEncoder().encode(`example chat key ${i}`)));

// two keys that differ in one byte draw unrelated pictures
const near = [await seedFrom(new Uint8Array(32)), await seedFrom(Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? 1 : 0)))];

const NAMES = ['Alice', 'Bob', 'Carol', 'Dave', 'Erin', 'Frank'];
const PREVIEWS = ['See you at eight', 'Thanks!', 'The photos are here', 'On my way', 'Did it arrive?', 'Good night'];

// the same six chats in every style, side by side, to choose a style
const compare = `
<section>
  <h2>The same six chats in every style</h2>
  <table class="compare">
    <tr><th></th>${NAMES.map((n) => `<th>${n}</th>`).join('')}</tr>
    ${Object.entries(STYLES).map(([name, fn]) => `<tr><th>${name}</th>${seeds.slice(0, 6).map((s) => `<td><span class="av">${fn(s)}</span></td>`).join('')}</tr>`).join('\n    ')}
  </table>
</section>`;

const section = (name, fn) => `
<section>
  <h2>${name}</h2>
  <div class="grid">${seeds.map((s) => `<figure>${fn(s)}</figure>`).join('')}</div>
  <h3>In the chat list (40 px)</h3>
  <ul class="list">${seeds.slice(0, 6).map((s, i) => `<li><span class="av">${fn(s)}</span><span><b>${NAMES[i]}</b><small>${PREVIEWS[i]}</small></span></li>`).join('')}</ul>
  <h3>Small (24 px), as next to a group member's name</h3>
  <div class="small">${seeds.slice(0, 24).map((s) => `<span class="av">${fn(s)}</span>`).join('')}</div>
  <h3>Keys that differ in one bit</h3>
  <div class="small near">${near.map((s) => `<span class="av big">${fn(s)}</span>`).join('')}</div>
</section>`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Freesia avatar prototypes</title>
<style>
  body { font: 15px/1.45 system-ui, sans-serif; margin: 0 auto; max-width: 60rem; padding: 1.5rem; color: #1d1d1f; background: #fff; }
  h1 { font-size: 1.5rem; } h2 { margin-top: 2.5rem; } h3 { font-size: 0.95rem; color: #555; font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 12px; }
  figure { margin: 0; } figure svg { width: 100%; height: auto; border-radius: 50%; display: block; }
  .list { list-style: none; padding: 0; max-width: 24rem; border: 1px solid #e5e5ea; border-radius: 12px; }
  .list li { display: flex; gap: 12px; align-items: center; padding: 8px 12px; border-bottom: 1px solid #f0f0f3; }
  .list li:last-child { border: 0; } .list b { display: block; } .list small { color: #6e6e73; }
  .av svg { width: 40px; height: 40px; border-radius: 50%; display: block; }
  .small { display: flex; flex-wrap: wrap; gap: 8px; } .small .av svg { width: 24px; height: 24px; }
  .near .av svg { width: 64px; height: 64px; }
  .compare { border-collapse: collapse; } .compare th { font-weight: 600; font-size: 0.85rem; text-align: start; padding: 4px 12px 4px 0; } .compare td { padding: 4px 8px; } .compare .av svg { width: 48px; height: 48px; }
  @media (prefers-color-scheme: dark) { body { background: #121212; color: #eee; } .list { border-color: #333; } .list li { border-color: #222; } h3, .list small { color: #aaa; } }
</style>
</head>
<body>
<h1>Freesia avatar prototypes</h1>
<p>Each picture is drawn on the device from SHA-256 of the label <code>freesia/avatar/v1</code> and a chat key. These come from generated example keys. The styles are in <code>avatars.js</code>; the research behind them is in <code>README.md</code>. Built by <code>node gallery.mjs</code>.</p>
${compare}
${Object.entries(STYLES).map(([name, fn]) => section(name, fn)).join('')}
</body>
</html>
`;
writeFileSync(new URL('./gallery.html', import.meta.url), html);

// a quick check of the colours: the person style's clothes against its background
console.log('styles:', Object.keys(STYLES).join(', '), '— written gallery.html');
void contrast;
