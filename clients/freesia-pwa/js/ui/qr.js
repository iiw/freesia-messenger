// Showing and scanning QR codes. Scanning takes camera frames and uses the
// browser's BarcodeDetector where it has one, otherwise our own decoder.

import { encodeQR, qrToSVG } from '../qr/encode.js';
import { decodeQR } from '../qr/decode.js';
import { h, isIOS } from './dom.js';
import { t } from '../i18n.js';
import { modal } from './dialogs.js';

/** An SVG element with the QR code of a text. */
function qrElement(text, pixels = 280) {
  return qrToSVG(document, encodeQR(new TextEncoder().encode(text), 'M'), pixels);
}

/**
 * Shows a key as a QR code for a short time, with a warning.
 * `seconds` limits how long it stays on screen.
 */
export function showQR({ title, text, warning, seconds = 60 }) {
  return modal((close, dialog) => {
    const timer = setTimeout(() => close(), seconds * 1000);
    dialog.addEventListener('close', () => clearTimeout(timer));
    const form = h('form', { method: 'dialog', class: 'vstack gap-4 items-center', onsubmit: (e) => { e.preventDefault(); close(); } },
      h('h3', null, title),
      h('div', { role: 'alert', 'data-variant': 'warning' }, warning),
      h('div', { class: 'qr' }, qrElement(text)),
      h('p', { class: 'text-light' }, t('The code disappears in {n} seconds.', { n: seconds })),
      h('button', { type: 'submit' }, t('Done')));
    return form;
  });
}

function detector() {
  if (typeof BarcodeDetector !== 'function') return null;
  try {
    return new BarcodeDetector({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

// The back camera, or any camera where there is none facing back (a laptop).
function camera() {
  const open = (video) => navigator.mediaDevices.getUserMedia({ video, audio: false });
  return open({ facingMode: 'environment' })
    .catch((e) => (e?.name === 'OverconstrainedError' ? open(true) : Promise.reject(e)));
}

// What to tell the user when the camera does not open. A browser that was
// told no (now, or once in its settings) refuses at once and asks nothing.
function cameraFault(e) {
  if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
    return isIOS
      ? t('Freesia may not use the camera. Allow it in Settings → Apps → Safari → Camera, then try again. Or paste the key as text.')
      : t('Freesia may not use the camera. Allow it in the browser\'s settings for this site, then try again. Or paste the key as text.');
  }
  if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') return t('This device has no camera. Paste the key as text instead.');
  if (e?.name === 'NotReadableError') return t('The camera is busy in another app. Close it and try again, or paste the key as text.');
  return t('The camera is not available. Paste the key as text instead.');
}

/** Opens the camera and resolves with the text of the first QR code seen, or undefined. */
export function scanQR() {
  if (!navigator.mediaDevices?.getUserMedia) return Promise.resolve(undefined);
  return modal((close, dialog) => {
    const video = h('video', { playsinline: true, muted: true, autoplay: true, class: 'scan-video' });
    const status = h('p', { class: 'text-light' }, t('Point the camera at the code.'));
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const native = detector();
    let stream = null;
    let stopped = false;
    let busy = false;

    const release = () => {
      stopped = true;
      stream?.getTracks().forEach((tr) => tr.stop());
    };
    dialog.addEventListener('close', release);
    const stop = (value) => {
      if (stopped) return;
      release();
      close(value);
    };

    const tick = async () => {
      if (stopped) return;
      if (!busy && video.readyState >= 2 && video.videoWidth) {
        busy = true;
        try {
          let text;
          if (native) {
            const found = await native.detect(video);
            text = found.find((c) => c.rawValue)?.rawValue;
          } else {
            // Our decoder works on a frame scaled to at most 800 pixels.
            const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const bytes = decodeQR(ctx.getImageData(0, 0, canvas.width, canvas.height));
            if (bytes) text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          }
          if (text) {
            stop(text);
            return;
          }
        } catch {
          // A frame that fails is skipped.
        } finally {
          busy = false;
        }
      }
      setTimeout(tick, 150);
    };

    // Started by a tap (the button that opened this dialog, or Try again),
    // so a browser that asks only after a tap asks now.
    const start = () => {
      retry.remove();
      status.before(video);
      status.textContent = t('Point the camera at the code.');
      camera()
        .then((s) => {
          if (stopped) {
            s.getTracks().forEach((tr) => tr.stop());
            return;
          }
          stream = s;
          video.srcObject = s;
          tick();
        })
        .catch((e) => {
          if (stopped) return;
          video.remove();
          status.textContent = cameraFault(e);
          footer.prepend(retry);
        });
    };
    const retry = h('button', { type: 'button', onclick: start }, t('Try again'));
    const footer = h('footer', { class: 'hstack gap-2 justify-end' }, h('button', { type: 'submit', 'data-variant': 'secondary' }, t('Cancel')));
    const form = h('form', { method: 'dialog', class: 'vstack gap-4', onsubmit: (e) => { e.preventDefault(); stop(undefined); } },
      h('h3', null, t('Scan code')),
      video,
      status,
      footer);
    start();
    return form;
  });
}
