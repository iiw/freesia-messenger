// Feedback on what the user did: toasts, a busy button, an inline "done",
// words for screen readers and the look of a press.

import { t } from '../i18n.js';
import { h, icon } from './dom.js';
import { MOTION, pop, prefersLessMotion } from './motion.js';

/** Shows a short notice with Oat's toast. */
export function toast(message, variant) {
  const el = window.ot?.toast?.(message, undefined, { variant });
  // Oat pauses a toast on hover. A tap on a touch screen starts a "hover"
  // that never ends, and the toast would stay forever.
  if (el && !matchMedia('(hover: hover)').matches) {
    el.onmouseenter = null;
    el.onmouseleave = null;
  }
  if (el) swipeAway(el);
}

// How far a toast must be pulled to go (px): sideways, and up (it sits at
// the top of the screen, with little room above it); or how fast (px/ms)
// for a shorter flick.
const SWIPE_ACROSS = 56;

const SWIPE_UP = 28;

const SWIPE_SPEED = 0.5;

/**
 * Lets a toast be pushed away with a finger or the mouse: up, left or
 * right. It follows the pointer along the axis it moves most on (never
 * down), and goes on in that direction once pulled far or fast enough;
 * otherwise it springs back.
 */
function swipeAway(el) {
  let start = null;
  let dx = 0;
  let dy = 0;
  const place = () => {
    const across = Math.abs(dx) >= -dy;
    el.style.translate = across ? `${dx}px 0` : `0 ${dy}px`;
    el.style.opacity = String(1 - Math.min(0.5, Math.max(Math.abs(dx), -dy) / 400));
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.button || start) return;
    start = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId };
    dx = 0;
    dy = 0;
    el.setPointerCapture?.(e.pointerId);
    el.classList.add('dragging');
  });
  el.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    dx = e.clientX - start.x;
    dy = Math.min(0, e.clientY - start.y);
    place();
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dt = Math.max(1, performance.now() - start.t);
    start = null;
    el.classList.remove('dragging');
    const across = Math.abs(dx) >= -dy;
    const dist = across ? Math.abs(dx) : -dy;
    const far = dist >= (across ? SWIPE_ACROSS : SWIPE_UP);
    if (e.type === 'pointerup' && (far || (dist >= 16 && dist / dt >= SWIPE_SPEED))) {
      const container = el.parentElement;
      const gone = () => {
        el.remove();
        if (container && !container.children.length) container.hidePopover?.();
      };
      el.classList.add('flung');
      el.style.translate = across ? `${Math.sign(dx) * 110}vw 0` : '0 -200%';
      el.style.opacity = '0';
      setTimeout(gone, prefersLessMotion() ? 0 : MOTION.d2);
      return;
    }
    // not far enough: back to its place
    el.style.translate = '';
    el.style.opacity = '';
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

/**
 * Runs `fn` while `button` is busy; resolves with its result, or undefined
 * without running it when the button (or one of `also`) is busy already: a
 * second tap or Enter does not do the work twice. The spinner appears only
 * after 150 ms, so a quick action does not flicker, and takes the place of
 * the label, so the button keeps its width (css/app.css). The button is not
 * disabled, so it keeps the focus; `also` (buttons that must not run in the
 * meantime, such as Decline next to Join) are shown disabled.
 */
export async function busy(button, fn, { also = [] } = {}) {
  const all = [button, ...also];
  if (all.some((b) => 'busy' in b.dataset)) return undefined;
  for (const b of all) b.dataset.busy = '';
  for (const b of also) b.setAttribute('aria-disabled', 'true');
  const timer = setTimeout(() => button.setAttribute('aria-busy', 'true'), 150);
  try {
    return await fn();
  } finally {
    clearTimeout(timer);
    button.removeAttribute('aria-busy');
    for (const b of all) delete b.dataset.busy;
    for (const b of also) b.removeAttribute('aria-disabled');
  }
}

let liveRegion = null;

/** Says `text` to screen readers (a polite live region), without showing it. */
export function announce(text) {
  if (!liveRegion) {
    liveRegion = h('div', { class: 'sr-only', role: 'status' });
    document.body.append(liveRegion);
  }
  liveRegion.textContent = '';
  setTimeout(() => { liveRegion.textContent = text; }, 50);
}

const doneState = new WeakMap(); // button -> {children, timer}

/**
 * An inline confirmation: the button shows a check and `text` ("Copied.",
 * "Saved.") for 1.5 s, at its width or wider, then its label again.
 */
export function doneIn(button, text, ms = 1500) {
  let st = doneState.get(button);
  if (st) clearTimeout(st.timer);
  else {
    st = { children: [...button.childNodes] };
    doneState.set(button, st);
    button.style.minInlineSize = `${button.getBoundingClientRect().width}px`;
  }
  const check = icon('check');
  button.replaceChildren(check, text);
  button.classList.add('done');
  pop(check);
  announce(text);
  st.timer = setTimeout(() => {
    doneState.delete(button);
    button.replaceChildren(...st.children);
    button.classList.remove('done');
    button.style.minInlineSize = '';
  }, ms);
}

// Press feedback. iOS Safari shows :active only with a touch listener on
// the element, and Oat's 1px nudge was all there was: a press sets
// data-pressed instead, and css/app.css scales buttons and tints rows by it.
// Rows (in lists that scroll) wait 60 ms, so a swipe that starts on a row
// does not light it up; a press shows for at least MOTION.press.
const ROWS = '.chat-item, .search-hit, .menu-rows > button';

const PRESSABLE = `button, a.button, [role=button], ${ROWS}`;

/** Starts the press feedback for the whole page; call once. */
export function pressFeedback() {
  let el = null;
  let shownAt = 0;
  let timer = 0;
  const show = () => {
    timer = 0;
    if (!el) return;
    el.dataset.pressed = '';
    shownAt = performance.now();
  };
  const release = (cancelled) => {
    if (!el) return;
    const target = el;
    el = null;
    if (timer) {
      clearTimeout(timer);
      timer = 0;
      // a row tapped faster than the delay still answers, unless the press became a scroll
      if (cancelled) return;
      target.dataset.pressed = '';
      shownAt = performance.now();
    }
    const left = MOTION.press - (performance.now() - shownAt);
    const off = () => { if (el !== target) delete target.dataset.pressed; };
    if (left > 0) setTimeout(off, left);
    else off();
  };
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    release(true);
    const t = e.target instanceof Element ? e.target.closest(PRESSABLE) : null;
    if (!t || t.matches(':disabled, [aria-disabled=true], [data-busy]')) return;
    el = t;
    if (t.matches(ROWS)) timer = setTimeout(show, 60);
    else show();
  }, { passive: true, capture: true });
  document.addEventListener('pointerup', () => release(false), { passive: true, capture: true });
  document.addEventListener('pointercancel', () => release(true), { passive: true, capture: true });
  window.addEventListener('blur', () => release(true));
}

/**
 * Makes a direct chat: {chatId, keyText}, or {chatId} alone when the server
 * cannot be reached and the chat is made later (`queued`, shown as a
 * warning); undefined on an error. The screen leaves the form either way,
 * so a second tap makes no second chat.
 */
export function newChat(app, opts) {
  return madeChat(app, () => app.client.newContact(opts));
}

/**
 * Runs work that makes a chat (newContact, createGroup) through app.run:
 * its result, or `{chatId, queued: true}` of the chat made later when it
 * answered `queued`, or undefined.
 */
export async function madeChat(app, work) {
  let chatId;
  const res = await app.run(() => work().catch((e) => {
    chatId = e?.code === 'queued' ? e.chatId : undefined;
    throw e;
  }));
  return res || (chatId ? { chatId, queued: true } : undefined);
}
