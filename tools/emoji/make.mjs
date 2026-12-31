// Makes clients/freesia-pwa/vendor/unicode-emoji/emoji.js from Unicode's
// emoji-test.txt (https://www.unicode.org/Public/emoji/latest/):
//
//   node tools/emoji/make.mjs emoji-test.txt > clients/freesia-pwa/vendor/unicode-emoji/emoji.js
//
// Every fully-qualified emoji, in the file's order and groups. The skin
// tones of an emoji have its name and go with it.
import { readFileSync } from 'node:fs';

const TONE = /[\u{1F3FB}-\u{1F3FF}]/u;
const text = readFileSync(process.argv[2], 'utf8');
const version = /^# Version: (\S+)$/m.exec(text)[1];
const groups = [];
const kind = (name) => name.split(':')[0];
for (const line of text.split('\n')) {
  const g = /^# group: (.+)$/.exec(line);
  if (g) groups.push({ name: g[1], items: [] });
  const m = /^([0-9A-F ]+?)\s*; fully-qualified\s*# \S+ E[\d.]+ (.+)$/.exec(line);
  if (!m) continue;
  const emoji = m[1].split(' ').map((x) => String.fromCodePoint(parseInt(x, 16))).join('');
  if (!TONE.test(emoji)) {
    groups.at(-1).items.push({ emoji, name: m[2], tones: [] });
  } else {
    const base = groups.at(-1).items.findLast((i) => kind(i.name) === kind(m[2]));
    if (!base) throw new Error(`the tone of no emoji before it: ${line}`);
    base.tones.push(emoji);
  }
}
const lines = groups.filter((g) => g.items.length)
  .map((g) => `  // ${g.name}\n  '${g.items.map((i) => [i.emoji, ...i.tones].join(',')).join(' ')}',`);
process.stdout.write(`// Every fully-qualified emoji of Unicode Emoji ${version}, made by
// tools/emoji/make.mjs from Unicode's emoji-test.txt (see README.md and
// LICENSE here): a string for each of its groups, the emoji separated
// by spaces, one with skin tones followed by them after commas.
export const VERSION = '${version}';
export const GROUPS = [
${lines.join('\n')}
];
`);
