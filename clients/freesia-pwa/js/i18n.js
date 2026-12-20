// Interface languages (plan 5.10). Each language is a JSON file in
// locales/: the key is the English string, the value its translation, or
// for strings with a number an object keyed by Intl.PluralRules categories.
// A missing string is shown in English. Placeholders are {name}; the
// result is plain text and goes into the page through textContent only.

export const LANGUAGES = [
  ['en', 'English'], ['zh', '中文'], ['hi', 'हिन्दी'], ['es', 'Español'], ['fr', 'Français'],
  ['ar', 'العربية'], ['bn', 'বাংলা'], ['ru', 'Русский'], ['pt', 'Português'], ['id', 'Bahasa Indonesia'],
  ['ur', 'اردو'], ['de', 'Deutsch'], ['ja', '日本語'], ['mr', 'मराठी'], ['te', 'తెలుగు'],
  ['tr', 'Türkçe'], ['ta', 'தமிழ்'], ['vi', 'Tiếng Việt'], ['ko', '한국어'],
];

const RTL = new Set(['ar', 'ur']);
const KNOWN = new Set(LANGUAGES.map(([code]) => code));

let lang = 'en';
let strings = {};
let english = {};
let plural = new Intl.PluralRules('en');

function fill(s, params) {
  return s.replace(/\{(\w+)\}/g, (m, k) => (params && k in params ? String(params[k]) : m));
}

/** The translation of an English string, with {placeholders} filled. */
export function t(key, params) {
  const v = strings[key];
  return fill(typeof v === 'string' && v ? v : key, params);
}

/** The translation of a string with the number n, as {n}. */
export function tn(key, n, params = {}) {
  const cat = plural.select(n);
  const pick = (table) => (table && typeof table === 'object' ? table[cat] ?? table.other : null);
  const s = pick(strings[key]) || pick(english[key]) || key;
  return fill(s, { n: new Intl.NumberFormat(lang).format(n), ...params });
}

export function language() { return lang; }
function direction() { return RTL.has(lang) ? 'rtl' : 'ltr'; }

/** The language to use: the saved choice, else the first known of navigator.languages, else English. */
export function pickLanguage(saved) {
  if (saved && KNOWN.has(saved)) return saved;
  for (const l of navigator.languages || [navigator.language]) {
    const base = String(l || '').toLowerCase().split('-')[0];
    if (KNOWN.has(base)) return base;
  }
  return 'en';
}

async function load(code) {
  try {
    const r = await fetch(new URL(`../locales/${code}.json`, import.meta.url));
    if (!r.ok) return {};
    const v = await r.json();
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** Loads a language and sets lang and dir on the page. */
export async function setLanguage(code) {
  lang = KNOWN.has(code) ? code : 'en';
  english = await load('en');
  strings = lang === 'en' ? english : await load(lang);
  plural = new Intl.PluralRules(lang);
  document.documentElement.lang = lang;
  document.documentElement.dir = direction();
}

// A date formatter takes long to make and each message of a feed needs
// two: one per language and options, made once.
const dateFormats = new Map();
function dateFormat(opts) {
  const key = `${lang} ${JSON.stringify(opts)}`;
  let f = dateFormats.get(key);
  if (!f) dateFormats.set(key, f = new Intl.DateTimeFormat(lang, opts));
  return f;
}

/** The time of day, without a padded hour: "9:05", "9:05 PM". */
export function formatClock(ms) {
  return dateFormat({ hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
}

// Whole calendar days from the day of `ms` to today (0 today, 1 yesterday).
function daysAgo(ms) {
  const d = new Date(ms);
  const now = new Date();
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  // a day is 23 or 25 hours long when the clocks change
  return Math.round((start(now) - start(d)) / 86400000);
}

/** A time anywhere in the history (search results): the time today, else date and time. */
export function formatTime(ms) {
  const d = new Date(ms);
  if (daysAgo(ms) === 0) return formatClock(ms);
  const opts = { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return dateFormat(opts).format(d);
}

/** The full date and time of a message, for its tooltip: "Sunday, 13 December 2026 at 03:05". */
export function formatFullTime(ms) {
  return dateFormat({ dateStyle: 'full', timeStyle: 'short' }).format(new Date(ms));
}

/** The time of a chat's last message in the chat list: the time today, the weekday within six days, else the date. */
export function formatListTime(ms) {
  const d = new Date(ms);
  const days = daysAgo(ms);
  if (days === 0) return formatClock(ms);
  if (days > 0 && days <= 6) return dateFormat({ weekday: 'short' }).format(d);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return dateFormat(sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'numeric', year: '2-digit' }).format(d);
}

/** The key of a message's calendar day, for the day separators of a feed. */
export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** A day separator in a feed: "today", "yesterday", the weekday within six days, else the date. */
export function formatDay(ms) {
  const d = new Date(ms);
  const days = daysAgo(ms);
  if (days === 0 || days === 1) return new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(-days, 'day');
  if (days > 1 && days <= 6) return dateFormat({ weekday: 'long' }).format(d);
  const opts = { day: 'numeric', month: 'long' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return dateFormat(opts).format(d);
}

/** Formats a byte count with binary units. */
export function formatSize(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: i ? 1 : 0 }).format(v)} ${units[i]}`;
}
