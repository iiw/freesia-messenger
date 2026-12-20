// The chat screen and the keyboard: the screen is fixed to the visible
// area and moves with the iOS keyboard as it slides (css/app.css, chat).

import { isIOS } from './dom.js';
import { prefersLessMotion } from './motion.js';

// How far (px) a finger moves on the feed before the keyboard closes.
const DRAG_CLOSES = 10;

// After the field loses the focus: when to read the visible height again (ms).
const KEYBOARD_SETTLES = 600;

// How long the composer and the feed slide with the keyboard (ms): the iOS
// keyboard's own time, on the `ease` curve.
const KEYBOARD_MS = 250;

/**
 * Changes the chat screen's height (--vv-h) with the keyboard, smoothly
 * and without work in every frame. The layout changes once; the composer
 * and the feed's scroller then slide with a transform, which the
 * compositor runs on its own: a height that changed in every frame laid
 * out the feed and its pictures 60 times a second and dropped frames on
 * the iPhone. The taller layout is the one on screen while they slide, so
 * nothing uncovered shows at the top: growing (the keyboard goes), the
 * new height comes first and they slide down to it; shrinking (the
 * keyboard comes), they slide up, and the new height comes in the last
 * frame. Each move starts from where they are, also halfway through
 * another. `move(null)` drops the height (while zoomed in).
 */
function heightMover(screenEl, scroller, bottom) {
  let committed = null;
  let anims = [];
  const els = [bottom, scroller];
  const topOf = () => bottom.getBoundingClientRect().top;
  const commit = (px) => {
    committed = px;
    if (px === null) screenEl.style.removeProperty('--vv-h');
    else screenEl.style.setProperty('--vv-h', `${px}px`);
  };
  const stop = () => {
    for (const a of anims) a.cancel();
    anims = [];
  };
  const slide = (from, to, then) => {
    if (Math.abs(from - to) < 1) { then?.(); return; }
    const frames = [{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }];
    anims = els.map((el) => el.animate(frames, { duration: KEYBOARD_MS, easing: 'ease', fill: 'forwards' }));
    const first = anims[0];
    // in the frame the slide ends: the new layout and no transform, together
    first.onfinish = () => {
      if (anims[0] !== first) return;
      then?.();
      stop();
    };
  };
  return (height) => {
    const target = height === null ? null : Math.round(height);
    if (target === null || committed === null || prefersLessMotion() || !bottom.isConnected) {
      stop();
      commit(target);
      return;
    }
    if (target === committed && !anims.length) return;
    const now = topOf();
    stop();
    if (target >= committed) {
      commit(target);
      slide(now - topOf(), 0);
    } else {
      const base = topOf();
      slide(now - base, target - committed, () => commit(target));
    }
  };
}

/**
 * Fits the chat screen to the visible area. iOS does not shrink the layout
 * for the keyboard: it shrinks the visual viewport and, to show a focused
 * field, pans it. The chat screen is fixed and takes the visual viewport's
 * height and offset (--vv-h, --vv-y), so the header stays at the top of
 * what is in view and the composer right above the keyboard, whatever iOS
 * pans; the feed keeps its bottom edge (endKeeper's fit()). While the user
 * zooms in, the screen keeps the whole layout's height.
 *
 * Two touches on iOS. A tap on the field focuses it with the field moved
 * far out of sight for a frame: iOS then has nothing to pan to, and the
 * screen does not jump up and back. A drag outside the composer while its
 * field has the focus closes the keyboard, as in other messengers.
 */
export function fitViewport(app, screenEl, scroller, bottom, field) {
  const vv = window.visualViewport;
  const move = heightMover(screenEl, scroller, bottom);
  if (vv) {
    // The visible height with the keyboard closed: the largest seen while
    // no field of the composer has the focus, again after a rotation. iOS
    // gives the smaller height in window.innerHeight too while the
    // keyboard is open.
    let full = 0;
    const orientation = screen?.orientation;
    if (orientation) app.on(orientation, 'change', () => { full = 0; });
    else app.on(window, 'orientationchange', () => { full = 0; });
    const place = () => {
      if (!bottom.contains(document.activeElement)) full = Math.max(full, vv.height);
      if (Math.abs(vv.scale - 1) >= 0.01) {
        move(null);
        screenEl.style.removeProperty('--vv-y');
        return;
      }
      move(vv.height);
      screenEl.style.setProperty('--vv-y', `${Math.max(0, Math.round(vv.offsetTop))}px`);
    };
    place();
    app.on(vv, 'resize', place);
    app.on(vv, 'scroll', place);
    // The keyboard starts to go down as the field loses the focus, but iOS
    // tells the new height only halfway: the screen starts growing at once,
    // to the whole height, and takes the real one when it comes (or soon
    // after, if nothing came).
    let check = 0;
    app.on(bottom, 'focusout', (e) => {
      if (e.relatedTarget?.matches?.('input, textarea, [contenteditable]')) return;
      if (Math.abs(vv.scale - 1) >= 0.01) return;
      // after this task, once the composer has its room for the home
      // indicator back, so that its move includes it
      queueMicrotask(() => move(full || vv.height));
      screenEl.style.setProperty('--vv-y', '0px');
      clearTimeout(check);
      check = setTimeout(place, KEYBOARD_SETTLES);
    });
    app.onLeave(() => clearTimeout(check));
  }
  // The screen clips what overflows it, and a clipping box can still be
  // scrolled by the browser bringing a focused field into view: it never
  // stays scrolled.
  app.on(screenEl, 'scroll', () => { if (screenEl.scrollTop || screenEl.scrollLeft) screenEl.scrollTo(0, 0); }, { passive: true });
  if (isIOS && field) {
    let tap = null;
    app.on(field, 'touchstart', (e) => {
      tap = document.activeElement !== field && e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    }, { passive: true });
    app.on(field, 'touchend', (e) => {
      const t0 = tap;
      tap = null;
      if (!t0 || document.activeElement === field) return;
      const t1 = e.changedTouches[0];
      if (Math.hypot(t1.clientX - t0.x, t1.clientY - t0.y) >= DRAG_CLOSES) return;
      e.preventDefault();
      field.style.transform = 'translateY(-99999px)';
      field.focus({ preventScroll: true });
      requestAnimationFrame(() => { field.style.transform = ''; });
    });
  }
  let startY = null;
  app.on(document, 'touchstart', (e) => {
    startY = e.touches.length === 1 && !bottom.contains(e.target) && bottom.contains(document.activeElement)
      ? e.touches[0].clientY : null;
  }, { passive: true });
  app.on(document, 'touchmove', (e) => {
    if (startY === null || Math.abs(e.touches[0].clientY - startY) < DRAG_CLOSES) return;
    startY = null;
    if (bottom.contains(document.activeElement)) document.activeElement.blur();
  }, { passive: true });
}
