// How a message's text is set on a page. Every page uses the same rules, so
// a word that holds together on one page holds together on the others.

// names that must not break at their hyphen
const WHOLE = /(XChaCha20-Poly1305|freesia-cli)/;
// a short part after a hyphen stays with its word ("чьего-то", "end-to-end",
// "हाथों-हाथ", "iPhone-இல்"); a letter counts with its vowel signs and viramas (\p{M})
export const short = (text) => text.replace(/([\p{L}\p{M}])-(?=(?:\p{L}\p{M}*){1,3}(?![\p{L}\p{M}]))/gu, '$1‑');
const words = (text, k) => text.split(WHOLE).map((part, i) => (i % 2 ? <span key={`${k}.${i}`} className="nowrap">{part}</span> : short(part)));
// `name` in a message is a command or a program: kept as it is, in code type
export const keep = (text) => text.split(/`([^`]+)`/).map((part, i) => (i % 2 ? <code key={i} dir="ltr">{part}</code> : words(part, i)));
