// Pictures and videos of a chat: thumbnails and frames made on this
// device, the Save and Share buttons of a file, and the full-screen
// viewer. Received files reach the page only as blob URLs in <img>,
// <video> and <audio> (message.js), or out through Save and Share (plan 5.7).

import { h, icon, download, isIOS, iconButton } from './dom.js';
import { t } from '../i18n.js';
import { sniffMedia } from '../client.js';
import { describeError } from './app.js';
import { modal } from './dialogs.js';
import { toast } from './feedback.js';

// How long a video may take to give a frame for its preview (ms).
const VIDEO_FRAME_WAIT = 5000;
// How long a video may take to start playing for its preview (ms).
const PLAY_WAIT = 2000;

/** `source` (a picture or a video's frame) as a JPEG at most `side` px on its longer side. */
export async function jpegOf(source, width, height, side, quality) {
  const scale = Math.min(1, side / Math.max(width, height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(width * scale));
  c.height = Math.max(1, Math.round(height * scale));
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return new Promise((r) => c.toBlob(r, 'image/jpeg', quality));
}

/**
 * A video element of `src` showing a frame from its first half second,
 * ready to be drawn, or null (not a video the browser plays, too slow, or
 * no frame but a black one). Off the page and muted. iOS draws no frame
 * of a video that has not played, so it plays for a moment first;
 * and for a large HEVC video it gave a black frame after a seek (a screen
 * recording that starts white), so a black frame is taken again after the
 * video has played a little. Free it with freeVideo().
 */
export async function videoFrame(src) {
  const v = document.createElement('video');
  v.muted = true;
  v.defaultMuted = true;
  v.playsInline = true;
  v.preload = 'auto';
  const once = (type) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), VIDEO_FRAME_WAIT);
    v.addEventListener(type, () => { clearTimeout(timer); resolve(); }, { once: true });
    v.addEventListener('error', () => { clearTimeout(timer); reject(new Error('video')); }, { once: true });
  });
  try {
    const meta = once('loadedmetadata');
    v.src = src;
    await meta;
    if (!v.videoWidth || !v.videoHeight) throw new Error('no picture');
    // Played first: iOS loads only the metadata of a video while no tap is
    // recent, and a seek never ended then (no frame after 5 s), while a
    // muted play() needs no tap and gave a frame in 0.3 s. A seek is the
    // way when playing is refused (Low Power Mode).
    if (!(await playedABit(v))) {
      const seeked = once('seeked');
      v.currentTime = Math.max(0.001, Math.min(0.5, (Number.isFinite(v.duration) ? v.duration : 0) / 4));
      await seeked;
    }
    if (v.readyState < 2) {
      const data = once('loadeddata');
      await Promise.race([v.play().catch(() => {}), new Promise((resolve) => setTimeout(resolve, PLAY_WAIT))]);
      v.pause();
      if (v.readyState < 2) await data;
    }
    if (blackFrame(v)) {
      // play on to a frame that is surely decoded and not black (a video
      // may also start dark), then take that one
      const from = v.currentTime;
      const moved = new Promise((resolve) => {
        const done = () => { clearTimeout(timer); v.removeEventListener('timeupdate', check); v.removeEventListener('ended', done); resolve(); };
        const check = () => { if (v.currentTime > from + 0.05 && !blackFrame(v)) done(); };
        const timer = setTimeout(done, VIDEO_FRAME_WAIT);
        v.addEventListener('timeupdate', check);
        v.addEventListener('ended', done);
      });
      await Promise.race([v.play().catch(() => {}), new Promise((resolve) => setTimeout(resolve, PLAY_WAIT))]);
      await moved;
      v.pause();
      if (blackFrame(v)) throw new Error('black');
    }
    return v;
  } catch {
    freeVideo(v);
    return null;
  }
}

/** Plays the muted `v` until its time moves, then pauses it; false if it would not play. */
async function playedABit(v) {
  let check;
  const moved = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), PLAY_WAIT);
    check = () => { if (v.currentTime > 0) { clearTimeout(timer); resolve(true); } };
    v.addEventListener('timeupdate', check);
  });
  try {
    // a browser may leave play() unsettled (a page in the background):
    // the wait for the time to move bounds it as well
    const played = v.play();
    played.catch(() => {});
    return await Promise.race([played.then(() => moved), moved]);
  } catch {
    return false;
  } finally {
    v.removeEventListener('timeupdate', check);
    v.pause();
  }
}

/** Whether the frame `v` shows now draws as black (or not at all). */
function blackFrame(v) {
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 16;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(v, 0, 0, 16, 16);
  const d = g.getImageData(0, 0, 16, 16).data;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && d[i] + d[i + 1] + d[i + 2] > 24) return false;
  return true;
}

export function freeVideo(v) {
  v.removeAttribute('src');
  v.load();
}

export async function makeThumb(file) {
  const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  const kind = sniffMedia(head);
  if (!kind || kind === 'image/heic' || kind.startsWith('audio/')) return undefined;
  let source = null;
  let free = () => {};
  try {
    if (kind.startsWith('image/')) {
      if (typeof createImageBitmap !== 'function') return undefined;
      source = await createImageBitmap(file);
      free = () => source.close?.();
    } else {
      // a video's preview is one of its first frames
      const url = URL.createObjectURL(file);
      source = await videoFrame(url);
      free = () => { if (source) freeVideo(source); URL.revokeObjectURL(url); };
      if (!source) { free(); return undefined; }
    }
    const width = source.videoWidth || source.width;
    const height = source.videoHeight || source.height;
    for (const side of [320, 200, 120]) {
      const blob = await jpegOf(source, width, height, side, 0.7);
      if (blob && blob.size <= 32768) return new Uint8Array(await blob.arrayBuffer());
    }
  } catch {
    // No preview then.
  } finally {
    free();
  }
  return undefined;
}

/**
 * The Save and Share buttons of a downloaded file (a Blob): icons, ghost buttons in
 * a bubble, round ones on the viewer's black (`onDark`). Share only where
 * the browser can share files.
 */
export function fileActions(file, name, { onDark = false, kind } = {}) {
  const cls = onDark ? 'icon round' : 'icon ghost';
  const out = [iconButton(t('Save'), icon('download-simple'), { class: cls, onclick: () => download(file, name) })];
  const asFile = new File([file], name, { type: shareType(name, kind) });
  if (navigator.canShare?.({ files: [asFile] })) {
    out.push(h('button', { type: 'button', class: cls, 'aria-label': t('Share'), title: t('Share'), onclick: () => navigator.share({ files: [asFile] }).catch((e) => {
      // AbortError: the user closed the share sheet. NotAllowedError: Chrome
      // shares only some kinds of files (a .zip never), though canShare()
      // said yes.
      if (e?.name === 'NotAllowedError') toast(t('This browser cannot share this kind of file. Save it instead.'), 'danger');
      else if (e?.name !== 'AbortError') toast(describeError(e), 'danger');
    }) }, icon(isIOS ? 'export' : 'share-network')));
  }
  return out;
}

// Types of files Chrome shares, by the end of the name (it refuses
// application/octet-stream, and a type that does not match the name).
// The sender's `mime` is not used: a picture, a video or audio gets the
// type its first bytes show.
const SHARE_TYPES = {
  pdf: 'application/pdf', txt: 'text/plain', text: 'text/plain', csv: 'text/csv',
  htm: 'text/html', html: 'text/html', css: 'text/css',
  mp3: 'audio/mpeg', m4a: 'audio/x-m4a', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  wav: 'audio/wav', flac: 'audio/flac', weba: 'audio/webm',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};

/** The type a file is shared with: what its bytes show, else what its name says. */
export function shareType(name, kind) {
  if (kind) return kind;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return Object.hasOwn(SHARE_TYPES, ext) ? SHARE_TYPES[ext] : 'application/octet-stream';
}

/**
 * The full-screen viewer for a picture or video of the feed (`from`, an
 * element with `viewItem`: {url, image, actions}). It goes on to the
 * chat's other pictures and videos on this device, in the feed's order:
 * the arrow keys, the buttons at its sides (with a mouse) and a swipe.
 */
export function viewMedia(from) {
  let cur = from;
  let media = null;
  let actionsBox = h('div', { class: 'viewer-actions' });
  const all = () => {
    const feed = cur.closest('.feed');
    return feed ? [...feed.querySelectorAll('[data-view]')] : [cur];
  };
  const rtl = () => getComputedStyle(document.documentElement).direction === 'rtl';
  let go = () => {};
  const prev = iconButton(t('Previous'), icon('caret-left', { flip: true }), { class: 'icon nav prev', onclick: () => go(-1) });
  const next = iconButton(t('Next'), icon('caret-right', { flip: true }), { class: 'icon nav next', onclick: () => go(1) });
  modal((close, dialog) => {
    dialog.classList.add('viewer');
    let first = true;
    const put = (el) => {
      cur = el;
      const { url, image, actions } = el.viewItem;
      const shown = image
        ? h('img', { src: url, alt: '' })
        : h('video', { src: url, controls: true, playsinline: true });
      if (image) shown.addEventListener('click', () => close());
      if (media) {
        if (media.tagName === 'VIDEO') media.pause();
        media.replaceWith(shown);
      } else {
        dialog.prepend(shown);
      }
      media = shown;
      const box = h('div', { class: 'viewer-actions' }, actions());
      actionsBox.replaceWith(box);
      actionsBox = box;
      const list = all();
      const i = list.indexOf(cur);
      const had = document.activeElement;
      prev.hidden = i <= 0;
      next.hidden = i < 0 || i >= list.length - 1;
      // a side button that hides itself (the first or the last one reached)
      // passes the focus on, so the arrow keys still reach the viewer
      if ((had === prev || had === next) && had.hidden) {
        const other = had === prev ? next : prev;
        if (!other.hidden) other.focus({ preventScroll: true });
        else { dialog.tabIndex = -1; dialog.focus({ preventScroll: true }); }
      }
      // the browser may refuse to start playing on its own; the controls stay
      if (!image) shown.play().catch(() => {});
      // a video the viewer opens with takes the focus, so Space plays it
      // and the arrows seek, not the Close button the dialog focused first
      // (one reached by the arrows leaves them to go on)
      if (!image && first) shown.focus({ preventScroll: true });
      first = false;
    };
    go = (step) => {
      const list = all();
      const i = list.indexOf(cur);
      if (i >= 0 && list[i + step]) put(list[i + step]);
    };
    dialog.addEventListener('keydown', (e) => {
      // a focused video seeks with the arrows
      if (e.target.tagName === 'VIDEO' || e.altKey || e.ctrlKey || e.metaKey) return;
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      go(rtl() ? -step : step);
    });
    // One finger only: a second one (a pinch) or a gesture the browser
    // takes over (pointercancel) is no swipe. touch-action in css/app.css
    // keeps the browser from taking a sideways move as a pan.
    let start = null;
    dialog.addEventListener('pointerdown', (e) => {
      start = !start && e.pointerType === 'touch' && e.target.tagName !== 'VIDEO' ? [e.clientX, e.clientY, e.pointerId] : false;
    });
    dialog.addEventListener('pointercancel', () => { start = null; });
    dialog.addEventListener('pointerup', (e) => {
      if (!start || e.pointerId !== start[2]) { start = null; return; }
      const dx = e.clientX - start[0];
      const dy = e.clientY - start[1];
      start = null;
      if (Math.abs(dx) < SWIPE_GOES || Math.abs(dx) < 1.5 * Math.abs(dy)) return;
      // a swipe to the left brings the next one, as turning a page
      go((dx < 0) !== rtl() ? 1 : -1);
    });
    queueMicrotask(() => put(from));
    return [
      iconButton(t('Close'), icon('x'), { class: 'icon close', onclick: () => close() }),
      prev,
      next,
      actionsBox,
    ];
  });
}

// How far a swipe in the viewer goes to bring the next picture (px).
const SWIPE_GOES = 60;
