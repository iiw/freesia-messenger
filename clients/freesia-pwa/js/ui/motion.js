// Motion from script: the tokens of css/app.css and the small animations
// of the interface, none when the user asked for less motion.

/**
 * The motion tokens of css/app.css (`--dur-*`, `--ease-*`) for animations
 * started from script. Keep the two in step.
 */
export const MOTION = Object.freeze({
  press: 90, // a press shows at least this long
  d1: 160, // small things: a fade, a dialog closing
  d2: 220, // an item coming in, a sheet
  d3: 300, // a screen, a row moving
  out: 'cubic-bezier(0.2, 0, 0, 1)', // coming in: fast, then settling
  in: 'cubic-bezier(0.4, 0, 1, 1)', // going away
  std: 'cubic-bezier(0.4, 0, 0.2, 1)', // moving from one place to another
  spring: 'cubic-bezier(0.34, 1.56, 0.64, 1)', // a small overshoot
});

const lessMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

/** True when the user asked for less motion. */
export function prefersLessMotion() {
  return !!lessMotion?.matches;
}

/**
 * Runs a Web Animations API animation on `el` and returns it; null when the
 * user asked for less motion (Oat's rule for that covers CSS only) or the
 * browser has no el.animate().
 */
export function animate(el, keyframes, options) {
  if (!el || typeof el.animate !== 'function' || prefersLessMotion()) return null;
  return el.animate(keyframes, options);
}

/** A new item comes in: it rises a little and fades in. */
export function enter(el) {
  return animate(el, [{ opacity: 0, transform: 'translateY(0.5rem)' }, { opacity: 1, transform: 'none' }],
    { duration: MOTION.d2, easing: MOTION.out });
}

/** Something new on a small thing (a count, a check): it grows in with a little overshoot. */
export function pop(el) {
  return animate(el, [{ opacity: 0, transform: 'scale(0.5)' }, { opacity: 1, transform: 'none' }],
    { duration: MOTION.d2, easing: MOTION.spring });
}

/** Something did not work: one short shake. */
export function shake(el) {
  return animate(el, [
    { transform: 'none' }, { transform: 'translateX(-0.25rem)' }, { transform: 'translateX(0.25rem)' },
    { transform: 'translateX(-0.125rem)' }, { transform: 'none' },
  ], { duration: MOTION.d3, easing: 'ease-in-out' });
}

/** Fades `el` out; resolves when it is gone from view (at once without motion). */
export async function fadeOut(el) {
  const a = animate(el, [{ opacity: 1 }, { opacity: 0 }], { duration: MOTION.d1, easing: MOTION.in, fill: 'forwards' });
  if (a) await a.finished.catch(() => {});
}

/** Fades `el` in (search results, a notice). */
export function fadeIn(el) {
  return animate(el, [{ opacity: 0 }, { opacity: 1 }], { duration: MOTION.d1, easing: MOTION.out });
}
