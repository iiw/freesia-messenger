// The languages of the PWA (clients/freesia-pwa/js/i18n.js), in its order.
// Each has messages/<code>.json, shaped like en.json; a missing string falls
// back to English.
import fs from 'node:fs';
import path from 'node:path';

export const LANGUAGES = [
  ['en', 'English'], ['zh', '中文'], ['hi', 'हिन्दी'], ['es', 'Español'], ['fr', 'Français'],
  ['ar', 'العربية'], ['bn', 'বাংলা'], ['ru', 'Русский'], ['pt', 'Português'], ['id', 'Bahasa Indonesia'],
  ['ur', 'اردو'], ['de', 'Deutsch'], ['ja', '日本語'], ['mr', 'मराठी'], ['te', 'తెలుగు'],
  ['tr', 'Türkçe'], ['ta', 'தமிழ்'], ['vi', 'Tiếng Việt'], ['ko', '한국어'],
];
export const CODES = LANGUAGES.map(([code]) => code);

// Open Graph wants language_TERRITORY
export const OG_LOCALE = {
  en: 'en_US', zh: 'zh_CN', hi: 'hi_IN', es: 'es_ES', fr: 'fr_FR', ar: 'ar_AR', bn: 'bn_BD',
  ru: 'ru_RU', pt: 'pt_BR', id: 'id_ID', ur: 'ur_PK', de: 'de_DE', ja: 'ja_JP', mr: 'mr_IN',
  te: 'te_IN', tr: 'tr_TR', ta: 'ta_IN', vi: 'vi_VN', ko: 'ko_KR',
};

// The site's address, given at build time (SITE_URL=https://example.org).
// Search engines take hreflang and canonical links only as full URLs, so
// without it the pages name no alternates rather than relative ones.
export const SITE = process.env.SITE_URL ? new URL(process.env.SITE_URL) : null;
// the pages load /_next/… and /mark.svg from the root, so the site works only there
if (SITE && (SITE.pathname !== '/' || SITE.search || SITE.hash)) {
  throw new Error(`SITE_URL must be the root of an origin, like https://example.org, not ${SITE.href}`);
}

// `page` is a path under the language, like 'contact/'; only the main
// pages have an x-default, the language picker at /.
export function alternates(lang, page = '') {
  if (!SITE) return undefined;
  return {
    canonical: lang ? `/${lang}/${page}` : '/',
    languages: Object.fromEntries([...CODES.map((c) => [c, `/${c}/${page}`]), ...(page ? [] : [['x-default', '/']])]),
  };
}

export const viewport = {
  // dark before the stylesheet arrives, with no white flash
  colorScheme: 'light dark',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#FAF9F5' },
    { media: '(prefers-color-scheme: dark)', color: '#0F140E' },
  ],
};

export const ICONS = { icon: '/favicon-32.png', apple: '/apple-touch-icon.png' };
// the picture a link to the site shows (scripts/card.html draws it); a
// full address is needed, so the pages name it only when built with SITE_URL
export const CARD = { url: '/og.jpg', width: 1200, height: 630, alt: 'Freesia: the chat list and a chat of the app' };
const RTL = new Set(['ar', 'ur']);

export const direction = (lang) => (RTL.has(lang) ? 'rtl' : 'ltr');

function read(lang) {
  try {
    return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'messages', `${lang}.json`), 'utf8'));
  } catch {
    return null;
  }
}

// English under the translation, so a string not translated yet shows in English
function merge(base, over) {
  if (Array.isArray(base)) {
    // a list of another length is an older text: its items no longer match
    const same = Array.isArray(over) && over.length === base.length;
    return base.map((v, i) => merge(v, same ? over[i] : undefined));
  }
  if (base && typeof base === 'object') {
    return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, merge(v, over?.[k])]));
  }
  return typeof over === 'string' && over ? over : base;
}

export function messages(lang) {
  return merge(read('en'), lang === 'en' ? null : read(lang));
}

// remembers a language picked by hand, for the next visit to /
export const REMEMBER = `document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[hreflang]');if(a)try{localStorage.setItem('freesia-lang',a.hreflang)}catch(_){}})`;
