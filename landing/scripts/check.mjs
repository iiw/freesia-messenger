// Checks the built site (run after `npm run build`): every language has its
// messages, shaped like en.json, and its three pages in out/ (the main one,
// the clients' and the author's) with their lang and dir, links to every
// other language, and no phrase left in English; with SITE_URL set, full
// alternate and canonical links. The main page's buttons lead to the
// clients' page and the releases; the clients' page has a card per client,
// and its buttons lead where lib/links.js says. Nothing is
// loaded from another site, on any page out/ holds. Inside the repository,
// the frame, the sizes and the languages the page shows are compared with
// the specification, the server's code and the app, and every link into the
// repository must lead to a file that is there.
// Exits non-zero, listing all the faults.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = path.join(root, 'out');
// every file under a folder whose name ends so
const files = (dir, end) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? files(p, end) : e.name.endsWith(end) ? [p] : [];
});
// a value in lib/<file>: a 'quoted string' or a number
const field = (file, name) => {
  const found = fs.readFileSync(path.join(root, 'lib', file), 'utf8').match(new RegExp(`(?:^|[{,])\\s*${name}: (?:'([^']*)'|(\\d+))`, 'm'));
  return found ? found[1] ?? found[2] : undefined;
};
// Markdown without its fenced blocks: a line of code that starts with "#" is no heading
const prose = (md) => md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');
const src = fs.readFileSync(path.join(root, 'lib/i18n.js'), 'utf8');
const list = src.slice(src.indexOf('LANGUAGES = ['), src.indexOf('];'));
const codes = [...list.matchAll(/\['([^']+)', '/g)].map((m) => m[1]);
if (!codes.length) throw new Error('no languages found in lib/i18n.js');
const en = JSON.parse(fs.readFileSync(path.join(root, 'messages/en.json'), 'utf8'));
const faults = [];
// what a reader sees: no tags, entities decoded, our no-break hyphens plain
const text = (html) => html.replace(/<[^>]+>/g, '').replace(/\u2011/g, '-')
  .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
// the address the site was built for (SITE_URL), if any, without a trailing slash
const site = process.env.SITE_URL ? new URL(process.env.SITE_URL).href.replace(/\/$/, '') : '';

// one policy, first in <head>, and no script but ours; the footer says
// "no cookies, nothing from other sites", so nothing may come from one
function pageFaults(where, html) {
  if ((html.match(/http-equiv="Content-Security-Policy"/g) || []).length !== 1) faults.push(`${where}: not exactly one CSP`);
  if (!html.startsWith('<!DOCTYPE html><html') || !/<head><meta http-equiv="Content-Security-Policy"/.test(html)) faults.push(`${where}: the CSP is not first in <head>`);
  // the whole policy, as scripts/strip.mjs writes it: this site's styles and
  // pictures and the page's own inline scripts by their hashes, nothing more
  const hashes = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
    .map(([, body]) => `'sha256-${crypto.createHash('sha256').update(body).digest('base64')}'`);
  if (!html.includes(`content="default-src 'none'; style-src 'self'; img-src 'self'; script-src ${hashes.join(' ') || "'none'"}; base-uri 'none'; form-action 'none'"/>`)) faults.push(`${where}: the CSP is not this page's own (it lets more in, or names other scripts)`);
  if (/<script\b(?![^>]*\bid="freesia-)/.test(html)) faults.push(`${where}: a foreign script`);
  if (/<script\b[^>]*\bsrc=/.test(html)) faults.push(`${where}: a script from a file`);
  for (const [, body] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    if (/cookie/i.test(body)) faults.push(`${where}: a script touches cookies`);
    // the footer also says what the browser keeps: a language picked by hand
    const kept = (body.match(/localStorage/g) || []).length - (body.match(/localStorage\.(?:get|set)Item\('freesia-lang'/g) || []).length;
    if (kept || /sessionStorage|indexedDB|\bcaches\b/.test(body)) faults.push(`${where}: a script keeps more in the browser than the language`);
  }
  for (const [tag] of html.matchAll(/<(?:img|source|link|script|iframe|video|audio|object|embed)\b[^>]*>/g)) {
    // a link to a page (rel alternate, canonical) is only an address; any
    // other one makes the browser call there, a preconnect included
    if (/^<link\b/.test(tag) && /\brel="(?:alternate|canonical)"/.test(tag)) continue;
    if (/\b(?:src|srcSet|href)="(?:https?:)?\/\//i.test(tag)) faults.push(`${where}: loads from another site: ${tag.slice(0, 80)}`);
  }
}

// digits of the other scripts read as these, to find a number in any language
const plain = (s) => s.replace(/\p{Nd}/gu, (d) => {
  const c = d.codePointAt(0);
  let zero = c;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
  return String(c - zero);
});

function shape(a, b, where) {
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return faults.push(`${where}: not a list of ${a.length}`);
    a.forEach((v, i) => shape(v, b[i], `${where}[${i}]`));
  } else if (a && typeof a === 'object') {
    if (!b || typeof b !== 'object') return faults.push(`${where}: missing`);
    for (const k of Object.keys(a)) shape(a[k], b[k], `${where}.${k}`);
    for (const k of Object.keys(b)) if (!(k in a)) faults.push(`${where}.${k}: not in en.json`);
  } else if (typeof b !== 'string' || !b.trim()) {
    faults.push(`${where}: empty`);
  }
}

// a phrase left in English: the same text of two words or more (one word
// may be a name, as GitHub is)
function leftovers(a, b, where) {
  if (Array.isArray(a)) a.forEach((v, i) => leftovers(v, b?.[i], `${where}[${i}]`));
  else if (a && typeof a === 'object') for (const k of Object.keys(a)) leftovers(a[k], b?.[k], `${where}.${k}`);
  else if (a === b && /\s/.test(a.trim())) faults.push(`${where}: still in English`);
}

// faults audits found and a later retranslation brought back once: each
// meant something else ("in person", "outdoors", "will not" for "cannot")
// One line per language: a key written twice keeps only its last list, and
// nothing says so.
const AVOID = {
  zh: ['亲手', '没有联邦', '删除它们', '获取服务器'],
  hi: ['पब्लिक की ', 'फ़ाइलें ऐप'],
  es: ['puede tener'],
  fr: ['peut avoir son serveur', 'Voyez-vous et scannez', 'pouvez pas vous voir', 'ce qui s\'intègre bien dans des scripts'],
  ar: ['تثق بها من قبل', 'لا اتحاد'],
  bn: ['চ্যানেলে পাঠান', 'ইন্টারনেট স্ক্যান করা বট', 'Files অ্যাপ'],
  ru: ['шифруют сквозным шифрованием'],
  pt: ['pode ter servidor', 'não chegam até você', 'endereço só dele', 'O mensageiro'],
  id: ['punya server', 'melawan Anda', 'hapus dulu jika perlu', 'salah satunya bisa diunduh'],
  ur: ['اپنے الگ پتے', 'Files ایپ', 'سرور حاصل کریں'],
  ja: ['証拠にならない', 'その人を信頼しているなら', '証明書は自分で取得します', '必要なら先に削除してください', 'スキャナーから隠れる', 'チャットは移せません'],
  mr: ['एन्क्रिप्ट होते.', 'Files ॲप', 'चॅट ज्याने सुरू केला'],
  te: ['మోస్తుంది', 'Files యాప్', 'స్కానర్‌ల నుంచి దాగి ఉంటుంది', 'అంటే టెర్మినల్, స్క్రిప్ట్‌ల కోసం'],
  tr: ['açıkta', 'sahteleyebilir', 'herkesin önünde tasarlandı'],
  ta: ['அதனால் அவற்றைப் படிக்க', 'Files செயலி'],
  vi: ['trao tận tay', '"Không liên hợp"', 'không chuyển đi được'],
  ko: ['그 사람을 믿는다면', '필요하다면 먼저 지우세요', '스캐너로부터 숨김', '그들은 그것이', '같은 서버와 함께 작동', '서버 받기'],
};

// an address of lib/links.js: a quoted one, or one built on REPO
const links = fs.readFileSync(path.join(root, 'lib', 'links.js'), 'utf8');
const address = (name) => {
  const m = links.match(new RegExp(`^export const ${name} = (?:'(https://[^']+)'|\`\\$\\{REPO\\}([^\`]*)\`)`, 'm'));
  const repoAt = (links.match(/^export const REPO = '(https:\/\/[^']+)'/m) || [])[1];
  return m ? m[1] ?? (repoAt && repoAt + m[2]) : undefined;
};
// the web app's address, which the clients' page links to and writes into
// its button in place of {site}; the console client's README; the releases;
// the specification's web page
const [webApp, cliDocs, releases, spec] = ['WEB_APP', 'CLI_DOCS', 'RELEASES', 'SPEC'].map(address);
for (const [name, v] of [['WEB_APP', webApp], ['CLI_DOCS', cliDocs], ['RELEASES', releases], ['SPEC', spec]]) if (!v) faults.push(`lib/links.js: no ${name}`);
// where a client runs: these names are the same in every language, any
// other word there (a single word, which the rule for phrases lets through)
// must be translated
const NAMES = ['iPhone', 'Android', 'macOS', 'Linux', 'Windows'];
// the text each page is known by: none of it may show on another language's page
const ENGLISH = { '': [en.hero.lead], 'clients/': [en.clients.lead, ...en.clients.items.map((it) => it.text.replace(/`/g, ''))], 'contact/': [en.contact.issues] };
// the pieces a string keeps as they are: {placeholders} and `names`
const kept = (s) => [...s.matchAll(/\{[a-z]+\}|`[^`]*`/g)].map((m) => m[0]).sort().join(' ');
function pieces(a, b, where) {
  if (Array.isArray(a)) a.forEach((v, i) => pieces(v, b?.[i], `${where}[${i}]`));
  else if (a && typeof a === 'object') for (const k of Object.keys(a)) pieces(a[k], b?.[k], `${where}.${k}`);
  else if (typeof a === 'string' && typeof b === 'string' && kept(a) !== kept(b)) faults.push(`${where}: keeps ${kept(b) || 'nothing'}, en.json ${kept(a) || 'nothing'}`);
}

// the title that counts the languages ("19 languages")
const counted = en.features.items.findIndex((item) => /^\d+ languages$/.test(item.title));
if (counted < 0) faults.push('en.features.items: no title that counts the languages');

for (const code of codes) {
  const file = path.join(root, 'messages', `${code}.json`);
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    for (const w of AVOID[code] || []) if (raw.includes(w)) faults.push(`${code}: "${w}" is back (see AVOID)`);
    // French sets a no-break space before : ; ! ? and inside « »; with a plain one the mark can start a line
    if (code === 'fr' && /[ ][:;!?»]|« /.test(raw)) faults.push('fr: a plain space before : ; ! ? » or after « (French takes a no-break space there)');
  }
  if (!fs.existsSync(file)) { faults.push(`${code}: no messages file`); continue; }
  const own = JSON.parse(fs.readFileSync(file, 'utf8'));
  shape(en, own, code);
  if (code !== 'en') { leftovers(en, own, code); pieces(en, own, code); }
  // the figures of the frame, whatever the language's digits
  for (const n of ['297', '256']) if (!plain(own.honest?.way?.caption || '').includes(n)) faults.push(`${code}.honest.way.caption: no ${n}`);
  if (!plain(own.features?.items?.[counted]?.title || '').includes(String(codes.length))) faults.push(`${code}.features.items[${counted}].title: the site has ${codes.length} languages`);
  en.clients.items.forEach((item, i) => {
    const mine = own.clients?.items?.[i];
    if (item.open.includes('{site}') && !(mine?.open || '').includes('{site}')) faults.push(`${code}.clients.items[${i}].open: no {site}, where the page writes the web app's address`);
    item.where.forEach((name, j) => {
      const said = mine?.where?.[j];
      if (NAMES.includes(name) ? said !== name : code !== 'en' && said === name) faults.push(`${code}.clients.items[${i}].where[${j}]: ${NAMES.includes(name) ? `must stay "${name}"` : 'still in English'}`);
    });
  });
  // each language has three pages: the main one (''), the clients' and the author's
  for (const sub of Object.keys(ENGLISH)) {
    const name = `${code}/${sub}`;
    const page = path.join(out, code, sub, 'index.html');
    if (!fs.existsSync(page)) { faults.push(`${name}: no page in out/ (build first)`); continue; }
    const html = fs.readFileSync(page, 'utf8');
    const dir = ['ar', 'ur'].includes(code) ? 'rtl' : 'ltr';
    if (!html.includes(`<html lang="${code}" dir="${dir}"`)) faults.push(`${name}: lang or dir wrong`);
    const up = sub ? '../../' : '../';
    for (const other of codes) {
      if (!html.includes(`href="${up}${other}/${sub}"`)) faults.push(`${name}: no link to ${other}`);
      if (site && !html.includes(`<link rel="alternate" hrefLang="${other}" href="${site}/${other}/${sub}"/>`)) faults.push(`${name}: no alternate for ${other}`);
    }
    if (site && !html.includes(`<link rel="canonical" href="${site}/${code}/${sub}"/>`)) faults.push(`${name}: no canonical`);
    if (site && sub && html.includes('x-default')) faults.push(`${name}: an x-default (only the main pages have one)`);
    if (site && !html.includes(`<meta property="og:image" content="${site}/og.jpg"/>`)) faults.push(`${name}: no picture for a link's preview`);
    if (!site && /rel="(alternate|canonical)"/.test(html)) faults.push(`${name}: a relative alternate or canonical`);
    if (!html.includes(`href="${sub ? '../' : './'}contact/"`)) faults.push(`${name}: no link to the author's page`);
    if (!html.includes(`href="${sub ? '../' : './'}clients/"`)) faults.push(`${name}: no link to the clients' page`);
    if (sub === 'clients/' && webApp) {
      // the address is written once, in lib/links.js: the link and the button's text both come from it
      if (!html.includes(`href="${webApp}"`)) faults.push(`${name}: no link to the web app (${webApp})`);
      if (!text(html).includes(new URL(webApp).host) || html.includes('{site}')) faults.push(`${name}: the button does not name the web app's address`);
      // the first card's button opens the web app and names it; the console client's leads to its README
      const open = html.indexOf(`<a class="button primary" href="${webApp}" target="_blank" rel="noopener">`);
      if (open < 0 || !html.slice(open, html.indexOf('</a>', open)).includes(`>${new URL(webApp).host}<`)) faults.push(`${name}: the first button does not open the web app in a new tab`);
      if (cliDocs && !html.includes(`<a class="button" href="${cliDocs}">`)) faults.push(`${name}: no button to the console client (${cliDocs})`);
      if (spec && !html.includes(`<a href="${spec}">`)) faults.push(`${name}: no link to the specification (${spec})`);
      const cards = (html.match(/class="actions start"/g) || []).length;
      if (cards !== en.clients.items.length) faults.push(`${name}: ${cards} cards, en.json has ${en.clients.items.length}`);
    }
    if (!sub && releases) {
      // the three buttons, under the hero and at the page's end
      const count = (s) => html.split(s).length - 1;
      if (count('<a class="button primary" href="./clients/">') !== 2) faults.push(`${name}: not two "Clients" buttons`);
      if (count(`<a class="button" href="${releases}">`) !== 2) faults.push(`${name}: not two buttons to the releases`);
      if (spec && count(`<a class="button" href="${spec}">`) !== 2) faults.push(`${name}: not two buttons to the specification (${spec})`);
    }
    if (!sub) {
      // the page shows what lib/ holds: a build older than lib/ would pass
      // the comparison with the repository and still show the old values
      const seen = text(html).replace(/\s/g, '');
      for (const part of ['header', 'record']) if (!seen.includes(field('vector.js', part))) faults.push(`${name}: the frame's ${part} is not lib/vector.js's (build again)`);
      const shown = [...(html.match(/<ul class="sizes">[\s\S]*?<\/ul>/) || [''])[0].matchAll(/<b>([^<]*)<\/b>/g)].map((m) => plain(m[1]).replace(/\D/g, ''));
      if (shown.join() !== ['algorithms', 'commands', 'accountBytes', 'serverLines'].map((n) => field('facts.js', n)).join()) faults.push(`${name}: the sizes are not lib/facts.js's (build again)`);
    }
    // every picture the page names is in out/
    for (const [, src] of html.matchAll(/(?:src|srcSet)="(\/[^"]+)"/g)) {
      if (!fs.existsSync(path.join(out, src))) faults.push(`${name}: ${src} is missing`);
    }
    if (code !== 'en' && ENGLISH[sub].some((t) => text(html).includes(t))) faults.push(`${name}: the text is in English`);
  }
}
const index = path.join(out, 'index.html');
if (!fs.existsSync(index)) faults.push('no out/index.html');
else {
  const html = fs.readFileSync(index, 'utf8');
  if (site && !html.includes(`<link rel="alternate" hrefLang="x-default" href="${site}/"/>`)) faults.push('/: no x-default alternate');
  if (site && !html.includes(`<meta property="og:image" content="${site}/og.jpg"/>`)) faults.push('/: no picture for a link\'s preview');
}
if (!fs.existsSync(path.join(out, 'og.jpg'))) faults.push('no out/og.jpg');
if (!fs.existsSync(path.join(out, '404.html'))) faults.push('no out/404.html');
// every page out/ holds, one this check knows or not: the policy, no script
// but ours, nothing from another site; nor do the stylesheets load anything
for (const p of files(out, '.html')) pageFaults(path.relative(out, p), fs.readFileSync(p, 'utf8'));
for (const p of files(out, '.css')) if (/@import|url\(\s*['"]?(?:https?:)?\/\//i.test(fs.readFileSync(p, 'utf8'))) faults.push(`${path.basename(p)}: loads from another site`);
// a host that reads out/_headers sends its lines with every page
const headers = path.join(out, '_headers');
if (fs.existsSync(headers) && /^\s*(?:set-cookie|link)\s*:/im.test(fs.readFileSync(headers, 'utf8'))) faults.push('_headers: sets a cookie or sends a Link header');

// The frame and the sizes on the page are copies; inside the repository
// they are compared with what they were copied from.
const repo = path.join(root, '..');
const vectors = path.join(repo, 'spec', 'test-vectors.json');
const draft = path.join(repo, 'spec', 'draft-buzanov-freesia.md');
const server = path.join(repo, 'server');
let compared = 0;
if (fs.existsSync(vectors)) {
  const v = JSON.parse(fs.readFileSync(vectors, 'utf8'));
  const record = v.records.find((r) => r.name === 'direct chat text message');
  const frame = v.frames.find((f) => f.record === record?.record);
  if (!record || !frame) faults.push('spec/test-vectors.json: no text message with its frame');
  else {
    if (field('vector.js', 'text') !== JSON.parse(record.json).text) faults.push('lib/vector.js: the text is not the test vector\'s');
    if (field('vector.js', 'header') !== frame.header) faults.push('lib/vector.js: the header is not the test vector\'s');
    if (field('vector.js', 'record') !== record.record) faults.push('lib/vector.js: the record is not the test vector\'s');
    if (!en.honest.way.caption.includes(`${record.record_length} bytes`)) faults.push(`en.honest.way.caption: the record has ${record.record_length} bytes`);
  }
  compared++;
}
if (fs.existsSync(draft)) {
  const text = prose(fs.readFileSync(draft, 'utf8'));
  const part = (title) => (text.match(new RegExp(`^# ${title}[^\\n]*\\n([\\s\\S]*?)(?=^# )`, 'm')) || [])[1] || '';
  const blocks = [...part('Cryptographic Building Blocks').matchAll(/^## ([^{\n]+?)\s*(?:\{|$)/gm)].map((m) => m[1]);
  const algorithms = blocks.filter((b) => !['Padding', 'Random Values'].includes(b));
  if (String(algorithms.length) !== field('facts.js', 'algorithms')) faults.push(`lib/facts.js: the draft names ${algorithms.length} algorithms (${algorithms.join(', ')})`);
  const commands = [...part('Commands').matchAll(/^## ([a-z][a-z0-9_-]*): /gm)].map((m) => m[1]);
  if (String(commands.length) !== field('facts.js', 'commands')) faults.push(`lib/facts.js: the draft has ${commands.length} commands (${commands.join(', ')})`);
  const secret = (text.match(/^\| Master secret \| (\d+) \|/m) || [])[1];
  if (secret !== field('facts.js', 'accountBytes')) faults.push(`lib/facts.js: the master secret has ${secret} bytes`);
  compared++;
}
if (fs.existsSync(server)) {
  let lines = 0;
  (function count(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) count(p);
      else if (e.name.endsWith('.go') && !e.name.endsWith('_test.go')) lines += fs.readFileSync(p, 'utf8').split('\n').length - 1;
    }
  })(server);
  const rounded = Math.floor(lines / 100) * 100;
  if (String(rounded) !== field('facts.js', 'serverLines')) faults.push(`lib/facts.js: the server has ${lines} lines of Go without tests, so serverLines is ${rounded}`);
  compared++;
}
// the page counts the app's languages, and speaks every one of them
const locales = path.join(repo, 'clients', 'freesia-pwa', 'locales');
if (fs.existsSync(locales)) {
  const app = fs.readdirSync(locales).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  if (app.join() !== [...codes].sort().join()) faults.push(`lib/i18n.js: the app's languages are ${app.join(', ')}`);
  compared++;
}
// A link into the repository leads to a file or a folder that is there, and
// a link to a section to a heading the file has: a renamed file or heading
// would break the page without anyone noticing.
const home = (fs.readFileSync(path.join(root, 'lib', 'links.js'), 'utf8').match(/REPO = '([^']+)'/) || [])[1];
if (!home) faults.push('lib/links.js: no REPO');
else if (fs.existsSync(path.join(repo, 'README.md'))) {
  const links = new Set();
  for (const p of files(out, '.html')) for (const m of fs.readFileSync(p, 'utf8').matchAll(/href="([^"]+)"/g)) if (m[1].startsWith(home)) links.add(m[1]);
  // a path spelled as its folders spell it: macOS finds readme.md too, GitHub does not
  const there = (file) => path.relative(repo, file).split(path.sep).every((name, i, all) => fs.readdirSync(path.join(repo, ...all.slice(0, i))).includes(name));
  // the anchor GitHub gives a heading
  const anchors = (file) => [...prose(fs.readFileSync(file, 'utf8')).matchAll(/^#{1,6}\s+(.+?)\s*$/gm)]
    .map((m) => m[1].toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-'));
  for (const link of links) {
    const [rest, anchor] = link.slice(home.length).split('#');
    const kind = (rest.match(/^\/(blob|tree)\/main\//) || [])[1];
    const file = kind ? path.join(repo, rest.replace(/^\/(blob|tree)\/main\//, '')) : path.join(repo, 'README.md');
    // (the issues and the releases are GitHub's own pages, not files)
    if (!kind && !['', '/issues', '/releases'].includes(rest)) faults.push(`${link}: not a link the check knows`);
    else if (!fs.existsSync(file) || !there(file) || fs.statSync(file).isDirectory() !== (kind === 'tree')) faults.push(`${link}: nothing like that in the repository`);
    else if (anchor !== undefined && !anchors(file).includes(anchor)) faults.push(`${link}: no such heading in ${path.relative(repo, file)}`);
  }
  if (!links.size) faults.push('no link to the repository on any page');
  compared++;
}

const built = fs.readdirSync(out, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== '_next' && !fs.existsSync(path.join(root, 'public', e.name))).map((e) => e.name);
for (const dir of built) if (!codes.includes(dir)) faults.push(`out/${dir}/: not a language in lib/i18n.js`);
for (const extra of ['404', '_not-found']) if (fs.existsSync(path.join(out, extra))) faults.push(`out/${extra}/ left`);

if (faults.length) {
  console.error(faults.join('\n'));
  process.exit(1);
}
console.log(`ok: ${codes.length} languages${compared === 5 ? ', the frame, the sizes, the languages and the links match the repository' : ' (outside the repository: the frame, the sizes, the languages and the links were not compared)'}`);
