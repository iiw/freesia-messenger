// DOM helpers. Every string goes into the page as text: h() sets children
// with text nodes and never parses markup (plan 5.7).

import { t } from '../i18n.js';

const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'multiple', 'open']);

// Raise ?v= whenever icons.svg changes: a browser keeps the sprite it once
// loaded in memory across reloads (seen in Chrome), and new icons stayed
// blank after an update. The service worker ignores the query.
const SPRITE = new URL('../../vendor/phosphor/icons.svg?v=5', import.meta.url).href;

// An icon from the vendored Phosphor sprite (vendor/phosphor/README.md).
// Decorative: the button around it carries the label. flip mirrors it for
// right-to-left languages (arrows).
export function icon(name, { flip = false } = {}) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', flip ? 'ph flip' : 'ph');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', `${SPRITE}#${name}`);
  svg.append(use);
  return svg;
}

/**
 * An icon button: `label` is its name for screen readers and its tooltip.
 * `attrs` go to the button (class, onclick, type to override "button").
 */
export function iconButton(label, glyph, attrs = {}) {
  return h('button', { type: 'button', ...attrs, 'aria-label': label, title: label }, glyph);
}

/**
 * h('button', {class: 'x', onclick: fn, dataset: {id: 1}}, 'text', child)
 * Attributes starting with "on" become listeners; strings become text nodes.
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      // a field's first value is also its default, so hasTypedText() can
      // tell what the user changed
      else if (k === 'value' && (tag === 'input' || tag === 'textarea')) { el.defaultValue = String(v); el.value = v; }
      else if (PROPS.has(k)) el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) {
  el.replaceChildren();
  return el;
}

/** Text that may be in any script: dir="auto" (plan 5.10). */
export function userText(tag, text, attrs = {}) {
  return h(tag, { dir: 'auto', ...attrs }, text ?? '');
}

/**
 * User text (a name, a title) placed inside a translated phrase: wrapped in
 * FIRST STRONG ISOLATE ... POP DIRECTIONAL ISOLATE, the plain-text form of
 * <bdi> and dir="auto", so that a name in another script keeps its own
 * direction and does not reorder the phrase around it (plan 5.10). Works
 * in any string: page text, toasts, dialogs. Several names: isolate each.
 */
export function isolate(text) {
  return `⁨${text ?? ''}⁩`;
}

/** Names joined with commas, each isolated. */
export function isolateList(names) {
  return names.map(isolate).join(', ');
}

/**
 * Saves bytes as a download without navigating to the file (plan 5.7). In
 * a Safari tab on iOS a download leaves the file's blob URL in the tab's
 * history, and once Safari is closed the tab comes back as
 * "WebKitBlobResource error 1": there the share sheet saves it (Save to
 * Files), and the link is used only when sharing is refused (no tap).
 */
export function download(data, name, mime = 'application/octet-stream') {
  const blob = new Blob([data], { type: mime });
  if (isIOS && !standaloneApp()) {
    const file = new File([blob], name, { type: mime });
    if (navigator.canShare?.({ files: [file] })) {
      navigator.share({ files: [file] }).catch((e) => {
        if (e?.name === 'NotAllowedError') linkDownload(blob, name);
      });
      return;
    }
  }
  linkDownload(blob, name);
}

function linkDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Copies text to the clipboard; resolves true on success. */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** The title of a chat view as the user sees it. */
export function chatTitle(c) {
  return c.title || c.peerName || (c.kind === 'group' ? t('Group') : t('New chat'));
}

/** Whether a direct chat still waits for the other person to add its key (a person may have no name: ''). */
export const awaitsPeer = (c) => c.kind === 'direct' && c.peerName === null;

/** How the key of a direct chat was exchanged, in words; null for a group and while nobody has joined. */
export function keyNote(c) {
  if (!c.via || awaitsPeer(c)) return null;
  return c.via === 'scan' ? t('Key exchanged in person.') : t('Key exchanged as text.');
}

/** A badge for the state of a chat (deleted, hidden, left, waiting for the other key, replaced), or null. */
export function stateBadge(c) {
  const [label, variant] = c.deleted ? [t('deleted'), 'danger']
    : c.left ? [c.kind === 'direct' ? t('hidden') : t('left'), 'secondary']
    : c.pending || (awaitsPeer(c) && !c.closed) ? [t('waiting'), 'warning']
    : c.closed || c.replaced ? [t('replaced'), 'secondary']
    : [];
  return label ? h('span', { class: 'badge', 'data-variant': variant }, label) : null;
}

/** A chat that is no longer in use (left, deleted or replaced): it can be read, not written to. */
export function isReadOnly(c) {
  return !!(c.left || c.deleted || c.closed);
}

/** iPhone or iPad, the latter also when it presents itself as a Mac. */
export const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Running as an app from the Home Screen (or installed), not in a browser tab. */
export const standaloneApp = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/** A mouse or a trackpad: a computer. Asked anew each time, since a mouse may come later. */
export const finePointer = () => matchMedia('(pointer: fine)').matches;
/** A touch screen without a mouse: a phone or a tablet. */
export const coarsePointer = () => matchMedia('(pointer: coarse)').matches;
/** A modal dialog is open: the keys of the screen under it do nothing. */
export const dialogOpen = () => !!document.querySelector('dialog[open]');
/** The key event belongs to an input method composing a character. */
export const composing = (e) => e.isComposing || e.keyCode === 229;

/** Resolves after `ms` milliseconds. */
export const later = (ms) => new Promise((r) => setTimeout(r, ms));

// A press on a composer button must not take the focus from the field. On
// iOS the field would lose it at the start of the tap: the keyboard closes,
// the composer gets its safe-area padding back and moves up, and the end of
// the tap lands beside the button, so it is never clicked. The field also
// keeps the keyboard open for the next message. Both events: iOS may move
// the focus on either of them.
export const keepFocus = (e) => e.preventDefault();

/** Resolves when the page is on screen (at once if it is). */
export function pageVisible() {
  return new Promise((resolve) => {
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', check);
      resolve();
    };
    document.addEventListener('visibilitychange', check);
    check();
  });
}
