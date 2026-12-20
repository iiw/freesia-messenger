// The connection state when it is not fine. It goes into the screen's
// header bar and floats just below it, over the content, so the screen
// does not jump when the connection drops and comes back.
//
// A state shows only once it has lasted SHOW_AFTER: a short reconnect, and
// the first connection after opening the app, never show "Connecting…".
// The notice changes only when the state does, not on every status event.

import { h, clear } from './dom.js';
import { t } from '../i18n.js';
import { busy } from './feedback.js';

const SHOW_AFTER = 800; // ms

// The state across screens: a new screen shows a state that has already
// lasted SHOW_AFTER at once, without waiting again.
const current = { key: '', since: 0 };

/** The state now: {key, refused}; key '' when everything is fine. */
function stateOf(app) {
  const statuses = app.client.signedIn ? app.client.status() : {};
  let refused = null;
  for (const [server, s] of Object.entries(statuses)) if (s === 'refused') refused = server;
  if (refused) return { key: `refused ${refused}`, refused };
  if ((app.client.signedIn && app.client.offline()) || !navigator.onLine) return { key: 'offline' };
  return { key: '' };
}

export function statusLine(app) {
  const el = h('div', { class: 'status-float', hidden: true });
  let shown = null; // the key on screen, null before the first render
  let timer = 0;

  const fill = (s, appear) => {
    clear(el);
    if (s.refused) {
      const retry = h('button', { type: 'button', 'data-variant': 'secondary', onclick: () => busy(retry, () => new Promise((resolve) => {
        // busy until the server answers one way or the other
        const off = app.client.on('status', (e) => { if (e.server === s.refused) done(); });
        const stop = setTimeout(() => done(), 10000);
        function done() { off(); clearTimeout(stop); resolve(); }
        app.client.retryServer(s.refused);
      })) }, t('Try again'));
      el.append(h('div', { role: 'alert', 'data-variant': 'danger', class: 'hstack gap-2 justify-between' },
        h('span', null, t('The server did not accept the address, the code or the key.')),
        retry));
    } else {
      el.append(h('div', { role: 'alert', 'data-variant': 'warning' }, t('Connecting…')));
    }
    el.classList.toggle('appear', appear);
    el.hidden = false;
  };

  const render = () => {
    const s = stateOf(app);
    if (s.key !== current.key) {
      current.key = s.key;
      current.since = Date.now();
    }
    if (s.key === shown) return;
    shown = s.key;
    clearTimeout(timer);
    clear(el);
    el.hidden = true;
    if (!s.key) return;
    const wait = SHOW_AFTER - (Date.now() - current.since);
    if (wait <= 0) fill(s, false);
    else timer = setTimeout(() => fill(s, true), wait);
  };
  app.listen('status', render);
  const on = () => render();
  window.addEventListener('online', on);
  window.addEventListener('offline', on);
  app.onLeave(() => {
    clearTimeout(timer);
    window.removeEventListener('online', on);
    window.removeEventListener('offline', on);
  });
  render();
  return el;
}
