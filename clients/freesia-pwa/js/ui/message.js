// One message of the feed: its bubble, author line, warnings, file body
// and time, and the plan of the feed (which element stands for which
// message, runs and day separators). The card of an answered message and
// the reactions are in answers.js. Decrypted text goes into the page only
// as text (plan 5.7).

import { h, userText, icon, chatTitle, isolate, isolateList, iconButton, pageVisible } from './dom.js';
import { t, formatClock, formatFullTime, formatDay, dayKey, formatSize } from '../i18n.js';
import { sniffMedia, safeFileName, unb64u, PART_SIZE } from '../client.js';
import { toast } from './feedback.js';
import { fadeOut, MOTION, shake } from './motion.js';
import { memberPicture, withHue } from './pictures.js';
import { fileActions, freeVideo, jpegOf, videoFrame, viewMedia } from './media.js';
import { originalCard, reactionBar, reactionText } from './answers.js';

// Messages of one sender less than this apart join into one run.
const RUN_GAP = 5 * 60 * 1000;

let lastId = 0;

/** An id for an element, unique in the page (aria-describedby and the like). */
const nextId = () => `c${++lastId}`;

/** Who wrote a message, as a line above it in a group, after the member's small picture. */
function authorLine(feed, m) {
  const a = m.author || {};
  if (a.status === 'own') return null;
  const name = a.name || t('Unknown');
  // an archived message has only the name the file gives: no picture, no contacts
  if (m.archived) {
    return h('div', { class: 'author' }, userText('strong', name),
      a.confirmed ? null : [' ', h('span', { class: 'badge', 'data-variant': 'warning' }, t('author not confirmed'))]);
  }
  if (a.confirmed) {
    const via = (a.contacts || []).map((c) => c.title).filter(Boolean);
    const viaOther = via.length && via.join(', ') !== name;
    return h('div', { class: 'author' }, memberPicture(feed.app.client, feed.chatId, m.from), withHue(userText('strong', name), m.from), viaOther ? h('span', { class: 'text-light' }, ` (${isolateList(via)})`) : null);
  }
  return h('div', { class: 'author' }, memberPicture(feed.app.client, feed.chatId, m.from), withHue(userText('strong', name), m.from), ' ', h('span', { class: 'badge', 'data-variant': 'warning' }, t('author not confirmed')));
}

function warningLine(m) {
  const names = isolateList((m.warningContacts || []).map((c) => c.title).filter(Boolean));
  // the file names nobody: the warning as it was, in general words
  if (m.archived && m.warning) {
    return h('div', { role: 'alert', 'data-variant': m.warning === 'contested' ? 'warning' : 'danger' },
      t('This message had a warning when its history was exported: its author may not be who it claims.'));
  }
  switch (m.warning) {
    case 'forgery': return h('div', { role: 'alert', 'data-variant': 'danger' }, t('Forged: this message claims to come from {name}, but they did not send it.', { name: names }));
    case 'forgery-own-name': return h('div', { role: 'alert', 'data-variant': 'danger' }, t('Someone sent this message in your name. You did not send it.'));
    case 'contested': return h('div', { role: 'alert', 'data-variant': 'warning' }, t('Two members look alike: {names}. Check who wrote this.', { names }));
    case 'third-participant': return h('div', { role: 'alert', 'data-variant': 'danger' }, t('Someone else knows the key of this chat: a third participant wrote here.'));
    default: return null;
  }
}

// The shape of each picture or video shown in this session, by file id: a
// chat opened again draws its frames at their size at once, before the
// files are read, so the feed does not move.
const shapes = new Map();

// A frame of each video without a preview shown in this session, by the
// file's hash: iOS draws a video in the feed only once it plays, so the frame is
// its poster.
const posters = new Map();
// The most posters kept: the oldest go first (each is a JPEG of up to
// POSTER_SIDE px).
const POSTERS_KEPT = 100;

// When a frame is tried to be taken from a video, in ms after the try
// before: a phone may be too busy for it just then (a large video that was
// sent this moment stayed grey on an iPhone until the app was restarted).
const POSTER_TRIES = [0, 3000, 15000, 60000];

// How long a picture's preview stays under it once it has loaded (ms).
const THUMB_KEEP = 1000;

// The longer side of a frame shown in the feed for a video without a
// preview (px).
const POSTER_SIDE = 720;

/**
 * The body of a file message, with update(m) for the next view of the same
 * message (uploading, queued, stored). A round tile at the start: arrow
 * down before the download (the tile is the Download button), a ring with
 * the progress while it runs, the file icon with Save and Share once it is
 * complete; arrow up while the user's own file is being sent. A picture
 * with a preview shows the preview dimmed with the tile over it; once
 * downloaded, the picture or video alone, in the same frame, and a tap opens
 * the viewer. `feed`: {app, chatId, blobURL, onTransfer}. `relayout()`
 * tells the message that the frame of a picture appeared.
 */
/** A file of an archived message that is not in the archive: its name and size. */
function archivedFile(m) {
  const f = m.file || {};
  const sub = h('span', { class: 'file-sub' }, h('span', { class: 'file-size', dir: 'auto' }, `${formatSize(f.size || 0)} · ${t('not in the archive')}`));
  const el = h('div', { class: 'file' }, h('div', { class: 'file-row' },
    h('span', { class: 'tile-box' }, h('span', { class: 'tile', 'aria-hidden': 'true' }, icon('file'))),
    h('span', { class: 'file-info' }, userText('span', f.name || t('file'), { class: 'file-name' }), sub)));
  return { el, frame: () => null, slot: () => sub, update() {} };
}

/** An archived message whose file is in the archive, in the form of a downloaded file message. */
function archivedAsLocal(m) {
  if (!m.archived) return m;
  return { ...m, file: { ...m.file, file: `a:${m.archive}:${m.n}`, download: { status: 'complete', key: m.file.key } } };
}

function fileBody(feed, m, relayout) {
  const { app, chatId, blobURL } = feed;
  const client = app.client;
  const f = m.file || {};
  let cur = m;
  // the name is someone else's text: a plain file name only (draft "Client Requirements")
  const name = safeFileName(f.name);
  const nameId = nextId();
  const box = h('div', { class: 'file' });
  const nameEl = userText('span', f.name || t('file'), { class: 'file-name', id: nameId });
  const size = h('span', { class: 'file-size', dir: 'auto' });
  const actions = h('span', { class: 'file-actions' });
  const ring = h('span', { class: 'ring', role: 'progressbar', 'aria-labelledby': nameId, 'aria-valuemin': 0, hidden: true });
  const tileBox = h('span', { class: 'tile-box' }, ring);
  let tile = null;
  let tileKind = '';

  // A picture shows in a frame: its preview, then the file over it, so
  // nothing moves when one replaces the other. The frame takes the shape
  // of whichever loads first.
  let frame = null;
  const shape = (w, ht) => {
    if (w && ht && !frame.dataset.shaped) {
      frame.dataset.shaped = '1';
      frame.style.aspectRatio = `${w} / ${ht}`;
    }
  };
  const asMedia = () => {
    if (frame) return frame;
    frame = h('div', { class: 'media-frame' });
    nameEl.classList.add('sr-only');
    size.classList.add('size-pill');
    frame.append(tileBox, size);
    box.replaceChildren(frame, nameEl);
    relayout();
    return frame;
  };
  const thumbBytes = f.thumb ? unb64u(f.thumb) : null;
  if (thumbBytes && sniffMedia(thumbBytes) === 'image/jpeg') {
    const thumb = h('img', { src: blobURL(thumbBytes, 'image/jpeg'), alt: '', class: 'thumb' });
    thumb.addEventListener('load', () => shape(thumb.naturalWidth, thumb.naturalHeight), { once: true });
    asMedia().prepend(thumb);
  } else {
    // the time goes on the size line (slot())
    box.append(h('div', { class: 'file-row' }, tileBox, h('span', { class: 'file-info' }, nameEl, h('span', { class: 'file-sub' }, size)), actions));
  }

  const setTile = (kind) => {
    if (kind === tileKind) return;
    tileKind = kind;
    const glyph = icon(kind === 'down' ? 'arrow-down' : kind === 'up' ? 'arrow-up' : 'file');
    const el = kind === 'down'
      ? iconButton(t('Download'), glyph, { class: 'tile', 'aria-describedby': nameId, onclick: () => fetchFile() })
      : h('span', { class: 'tile', 'aria-hidden': 'true' }, glyph);
    el.dataset.kind = kind;
    if (tile) tile.replaceWith(el);
    else tileBox.prepend(el);
    tile = el;
  };
  // "12 MB of 95.4 MB": parts of 1,000,000 bytes, the last one shorter
  const amount = (done) => formatSize(Math.min(done * PART_SIZE, f.size ?? 0));
  /** The ring and the size line: null hides the ring; no total yet spins it. */
  const progress = (done, total) => {
    if (done === null) {
      ring.hidden = true;
      ring.classList.remove('spin');
      size.textContent = f.size !== undefined ? formatSize(f.size) : '';
      return;
    }
    ring.hidden = false;
    ring.classList.toggle('spin', !total);
    if (!total) {
      ring.removeAttribute('aria-valuenow');
      ring.removeAttribute('aria-valuetext');
      return;
    }
    ring.style.setProperty('--p', String(Math.min(1, done / total)));
    ring.setAttribute('aria-valuemax', String(total));
    ring.setAttribute('aria-valuenow', String(Math.min(done, total)));
    const text = t('{done} of {total}', { done: amount(done), total: formatSize(f.size ?? 0) });
    ring.setAttribute('aria-valuetext', text);
    size.textContent = text;
  };

  let running = false;
  let shown = false;
  let stored = false;
  // Settles once a file already on this device is shown, its picture or
  // video loaded (or failed): the feed waits for it a moment before it
  // appears, so that it does not grow under the reader's eyes.
  let markLoaded;
  const loaded = new Promise((r) => { markLoaded = r; });
  const setRunning = (on) => {
    running = on;
    tileBox.classList.toggle('running', on);
    if (tile?.tagName === 'BUTTON') tile.toggleAttribute('aria-disabled', on);
  };
  /** Not on this device: the Download tile, and how far an earlier download got. */
  const offer = () => {
    // an archive's file that cannot be read: there is nothing to download
    if (cur.archived) {
      setTile('file');
      progress(null);
      size.textContent = `${formatSize(f.size || 0)} · ${t('not in the archive')}`;
      return;
    }
    setTile('down');
    progress(null);
    client.downloadState(cur.file).then((s) => {
      if (!s || shown) return;
      setRunning(!!s.running);
      progress(s.done, s.total);
    }).catch(() => {});
  };
  // The frame a video in the feed shows: its preview, or one taken from it.
  const videoPoster = (v, url) => {
    v.muted = true;
    const preview = asMedia().querySelector('.thumb');
    if (preview) { v.poster = preview.src; return; }
    const known = posters.get(cur.file.hash || f.file);
    if (known) { v.poster = blobURL(known, 'image/jpeg'); return; }
    takePoster(v, url);
  };
  const takePoster = async (v, url) => {
    for (const wait of POSTER_TRIES) {
      if (wait) {
        await new Promise((r) => setTimeout(r, wait));
        await pageVisible();
        if (!v.isConnected) return; // `url` is gone with the screen
      }
      const still = await videoFrame(url);
      if (!still) continue;
      try {
        const blob = await jpegOf(still, still.videoWidth, still.videoHeight, POSTER_SIDE, 0.8);
        if (!blob) continue;
        posters.set(cur.file.hash || f.file, blob);
        if (posters.size > POSTERS_KEPT) posters.delete(posters.keys().next().value);
        v.poster = blobURL(blob, 'image/jpeg');
      } finally {
        freeVideo(still);
      }
      return;
    }
  };
  const show = async (key) => {
    shown = true;
    // from disk, not read into memory: a chat may hold gigabytes of videos
    const file = await client.fileBlob(key);
    const kind = sniffMedia(new Uint8Array(await file.slice(0, 32).arrayBuffer()));
    setRunning(false);
    progress(null);
    const audio = kind?.startsWith('audio/');
    if (kind && kind !== 'image/heic' && !audio) {
      const url = blobURL(file, kind);
      const image = kind.startsWith('image/');
      const open = () => viewMedia(media);
      // In the feed a video shows its first frame (#t= makes iOS draw it)
      // and plays only in the viewer.
      const media = image
        ? h('img', { src: url, alt: '', class: 'media', draggable: 'false', onclick: open })
        : h('div', { class: 'video', role: 'button', tabindex: 0, 'aria-label': t('Show'), onclick: open, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } },
          h('video', { src: `${url}#t=0.001`, class: 'media', preload: 'metadata', playsinline: true, draggable: 'false' }),
          icon('play'));
      if (!image) videoPoster(media.querySelector('video'), url);
      media.dataset.view = '';
      media.viewItem = { url, image, actions: () => fileActions(file, name, { onDark: true, kind }) };
      // The file itself covers its preview, which goes once the file has
      // loaded. Without a preview the frame takes the file's shape then.
      const el = image ? media : media.querySelector('video');
      const fr = asMedia();
      // The file fades in over its preview, and the tile and size fade
      // out. The preview stays under it for a while: iOS reports a large
      // picture loaded some frames before it paints it, and a frame whose
      // preview was already gone showed empty in between. Waiting for
      // img.decode() instead held 12-megapixel photos back for seconds on
      // an iPhone. (Under a picture with transparent parts the preview
      // would show through, so it goes once the picture is surely drawn.)
      const done = () => {
        fr.classList.add('loaded');
        setTimeout(() => { tileBox.remove(); size.remove(); }, MOTION.d2);
        setTimeout(() => fr.querySelector('.thumb')?.remove(), THUMB_KEEP);
        markLoaded();
      };
      el.addEventListener(image ? 'load' : 'loadedmetadata', () => {
        const w = image ? el.naturalWidth : el.videoWidth;
        const ht = image ? el.naturalHeight : el.videoHeight;
        if (w && ht) shapes.set(f.file, [w, ht]);
        shape(w, ht);
        done();
      }, { once: true });
      el.addEventListener('error', () => { fr.classList.add('loaded'); markLoaded(); }, { once: true });
      // over the preview, under the tile, the size and the time
      const thumb = fr.querySelector('.thumb');
      if (thumb) thumb.after(media);
      else fr.prepend(media);
      fr.classList.add('ready');
      return;
    }
    setTile('done');
    actions.replaceChildren(...fileActions(file, name, { kind }));
    // the browser's own player; it goes if the browser cannot play the file
    // (Safari gives an Ogg FLAC no error, only a length of 0)
    if (audio) box.append(h('audio', { src: blobURL(file, kind), controls: true, preload: 'metadata', 'aria-labelledby': nameId,
      onerror: (e) => e.target.remove(), onloadedmetadata: (e) => { if (!e.target.duration) e.target.remove(); } }));
    markLoaded();
  };
  const fetchFile = async () => {
    if (running || shown) return;
    setRunning(true);
    progress(0, 0);
    const res = await app.run(() => client.downloadFile(chatId, cur.seq));
    setRunning(false);
    if (!res) {
      // the parts already downloaded stay: the tile goes on from them
      if (!shown) offer();
      return;
    }
    // a complete file is shown by its 'transfer' event; this covers a missed one
    if (res.status === 'complete') { if (!shown) await show(res.key); return; }
    offer();
    if (res.status === 'missing') toast(t('This file is no longer on the server.'), 'warning');
    else toast(t('This file is damaged.'), 'danger');
  };

  // 'transfer' events of this file (feedView)
  feed.onTransfer(f.file, box, (e) => {
    if (e.dir === 'up') {
      if (cur.pending && !e.finished) progress(e.done, e.done ? e.total : 0);
      return;
    }
    // another message may name the same file id with a different file
    if (shown || !stored || e.hash !== cur.file.hash) return;
    if (!e.finished) {
      setRunning(true);
      progress(e.done, e.total);
      return;
    }
    setRunning(false);
    if (e.status === 'complete' && e.key) show(e.key).catch(() => { shown = false; offer(); });
    else offer();
  });

  const update = (next) => {
    cur = next;
    if (next.pending) {
      // the user's own file: being uploaded, then its message waits in the queue
      setTile('up');
      if (next.upload) progress(next.upload.done, next.upload.done ? next.upload.total : 0);
      else progress(null);
      return;
    }
    const d = next.file?.download;
    if (!stored) {
      stored = true;
      if (d?.status === 'complete' && d.key) {
        // On this device: read quietly, with no download tile or size over
        // the preview. If the copy is gone (the browser cleared it), the
        // download is offered again.
        setTile('file');
        progress(null);
        const known = shapes.get(f.file);
        if (known) { asMedia(); shape(...known); }
        frame?.classList.add('quiet');
        show(d.key).catch(() => { shown = false; frame?.classList.remove('quiet'); offer(); markLoaded(); });
      } else {
        // never downloaded, freed, missing or damaged: a tap or the automatic queue brings it
        offer();
        markLoaded();
      }
    } else if (!shown && !running && d?.status === 'complete' && d.key) {
      show(d.key).catch(() => { shown = false; offer(); });
    }
  };
  update(m);
  if (m.pending) markLoaded();
  return {
    el: box,
    update,
    loaded,
    frame: () => (frame && box.contains(frame) ? frame : null),
    slot: () => (frame ? null : box.querySelector('.file-sub')),
  };
}

/**
 * A message's time and, for the user's own messages, their state: a clock
 * while it is being sent (shown only after a moment), a check once the
 * server stored it, a warning with Discard when it could not be sent.
 * update(m) returns the state it had before.
 */
function metaView(feed, li) {
  const time = h('time', { dir: 'auto' });
  const status = h('span', { class: 'status' });
  const el = h('span', { class: 'meta' }, time, status);
  let state = '';
  let cur = null;
  // the bubble fades out first; it comes back if the discard fails
  const discard = async () => {
    await fadeOut(li);
    const ok = await feed.app.run(async () => { await feed.app.client.discardQueued(cur.id); return true; });
    if (!ok) for (const a of li.getAnimations?.() || []) a.cancel();
    feed.refresh();
  };
  const update = (m) => {
    cur = m;
    const clock = m.ts ? formatClock(m.ts) : '';
    if (time.textContent !== clock) {
      time.textContent = clock;
      // the whole date on hover, and in a form machines read
      time.title = m.ts ? formatFullTime(m.ts) : '';
      time.dateTime = m.ts ? new Date(m.ts).toISOString() : '';
    }
    const s = !m.own || m.archived ? '' : !m.pending ? 'stored' : m.failed ? 'failed' : m.waiting ? 'waiting' : 'sending';
    const was = state;
    if (s === state) return was;
    state = s;
    status.className = s ? `status ${s}` : 'status';
    switch (s) {
      case 'stored': status.replaceChildren(icon('check')); break;
      case 'sending': status.replaceChildren(h('span', { role: 'img', 'aria-label': t('sending') }, icon('clock'))); break;
      case 'waiting': status.replaceChildren(h('span', { class: 'badge', 'data-variant': 'secondary' }, t('waiting'))); break;
      case 'failed':
        status.replaceChildren(icon('warning-circle'), h('span', null, t('not sent')),
          h('button', { type: 'button', class: 'link', onclick: discard }, t('Discard')));
        break;
      default: status.replaceChildren();
    }
    return was;
  };
  return { el, update, state: () => state };
}

/**
 * Who a message is from, for runs of messages (arrange()). A message with
 * a warning stands alone, and an author whose confirmation or name changes
 * starts a new run.
 */
function runKey(m) {
  if (m.warning) return '';
  if (m.own) return 'own';
  const a = m.author || {};
  return `${m.from ?? 'peer'}|${a.confirmed ? 1 : 0}|${a.name ?? ''}`;
}

/**
 * Where a message stays the same message in the feed: its id. A file being
 * uploaded has no message yet; it goes by its file id, and the message
 * that follows takes its place (alias). Exported for the tests.
 */
export function feedKey(m) {
  if (m.archived) return `a:${m.archive}:${m.n}`;
  if (m.upload) return `u:${m.id}`;
  return m.id ? `m:${m.id}` : `s:${m.seq}`;
}

/** The key a message's earlier view had in the feed, if it was the user's upload. */
export function aliasKey(m) {
  return !m.upload && m.own && m.type === 'file' && m.file?.file ? `u:${m.file.file}` : null;
}

/**
 * The messages of a page with their keys, in order: an upload whose message
 * is already in the page is left out, and a key seen twice counts once.
 */
export function planFeed(msgs) {
  const out = [];
  const keys = new Set();
  const replaced = new Set(msgs.map(aliasKey).filter(Boolean));
  for (const m of msgs) {
    const key = feedKey(m);
    if (keys.has(key) || replaced.has(key)) continue;
    keys.add(key);
    out.push({ m, key, alias: aliasKey(m) });
  }
  return out;
}

/**
 * What the bubble shows, apart from the time and the state: two views of
 * one message with the same content can be patched in place. Exported for
 * the tests.
 */
export function contentSig(m) {
  const f = m.file;
  return JSON.stringify([m.type, !!m.shown, m.placeholder ?? null, m.text ?? null, m.title ?? null,
    m.own ? 'own' : [m.from ?? null, m.author ?? null], m.warning ?? null, m.warningContacts ?? null,
    m.invite ?? null, f ? [f.file ?? null, f.name ?? null, f.size ?? null, f.thumb ?? null] : null,
    // where the original is may change (it waited in the queue): patched in place
    m.original ? { ...m.original, seq: 0, id: 0 } : null, m.fragment ?? null]);
}

const views = new WeakMap(); // the element of a message -> its view now

/** The view of the message whose element in the feed is `li`. */
export const viewOf = (li) => views.get(li);

/**
 * A reaction that stands by itself: on a message that is not in the chat,
 * the card of its copy, with the chips under it; one that changes nothing
 * (its author is not who it claims), its text under the warning.
 */
function loneReaction(m, meta) {
  if (m.reactions?.length) return null;
  return h('p', { class: 'text' }, m.on === false ? t('Reaction taken back: {emoji}', { emoji: reactionText(m.text) }) : t('Reaction: {emoji}', { emoji: reactionText(m.text) }), meta.el);
}

/**
 * One message in the feed: {el, update(m)}; el is null for a message that
 * is not shown. update(m) takes a later view of the same message (queued,
 * then stored) and changes only what changed.
 */
export function messageItem(feed, m) {
  if (!m.shown) return { el: null, update() {} };
  if (m.placeholder === 'newer-version') {
    return { el: h('li', { class: 'note' }, t('A message from a newer version of Freesia. Update the app to see it.')), update() {} };
  }
  // An invitation is a status, not a bubble: nothing in it can be pressed
  // (the user answers it above the chat list), and it joins no run.
  const status = m.type === 'invite';
  // the reactions of several people on a message that is not here: nobody's bubble
  const holder = m.type === 'reaction' && !!m.reactions?.length;
  const li = h('li', { class: status ? 'msg status' : holder ? 'msg holder' : m.own ? 'msg own' : 'msg', dataset: { from: status || m.type === 'reaction' ? '' : runKey(m), kind: m.type } });
  if (m.archived) li.classList.add('archived');
  if (!holder && (m.archived ? m.author?.status === 'member' : feed.group)) {
    const a = authorLine(feed, m);
    if (a) li.append(a);
  }
  const w = warningLine(m);
  if (w && !holder) li.append(w);
  const meta = metaView(feed, li);
  const card = m.original ? originalCard(feed, m) : null;
  const bar = status ? null : reactionBar(feed, m);
  if (card) li.append(card.el);
  let body = null;
  // A file's time sits on its picture or on its size line, unless there
  // is a failure to show: then on a line of its own.
  const placeMeta = () => {
    const frame = body?.frame();
    li.classList.toggle('has-media', !!frame);
    if (!body) return;
    const failed = meta.state() === 'failed';
    const place = (!failed && (frame || body.slot())) || li;
    if (meta.el.parentNode === place) return;
    // over the reactions
    if (place === li && bar?.el.parentNode === li) li.insertBefore(meta.el, bar.el);
    else place.append(meta.el);
  };
  if (['text', 'reply', 'quote'].includes(m.type)) {
    const text = userText('p', m.text, { class: 'text' });
    text.append(meta.el);
    li.append(text);
  } else if (status) {
    const title = isolate(m.invite?.title || m.text || t('Group'));
    let name = '';
    if (m.archived) name = isolate((m.own ? m.chatTitle : m.author?.name) || '');
    else try { name = isolate(chatTitle(feed.app.client.getChat(feed.chatId))); } catch { /* the chat is gone */ }
    const text = h('p', { class: 'text', dir: 'auto' }, icon('users-three'),
      m.own ? t('You invited {name} to the group {title}', { name, title }) : t('{name} invited you to the group {title}', { name, title }));
    text.append(meta.el);
    li.append(text);
  } else if (m.type === 'reaction') {
    li.append(loneReaction(m, meta) || '');
  } else {
    if (m.type === 'file') {
      // a file in the archive shows as a downloaded one does
      body = m.archived && !m.file?.key ? archivedFile(m) : fileBody(feed, archivedAsLocal(m), () => placeMeta());
      li.append(body.el);
    }
    li.append(meta.el);
  }
  if (bar) li.append(bar.el);
  const tools = status || m.type === 'reaction' ? null : feed.tools?.(li);
  if (tools) li.append(tools);
  const update = (next) => {
    views.set(li, next);
    li.dataset.seq = next.seq ?? '';
    li.dataset.ts = next.ts ?? '';
    const was = meta.update(next);
    const failed = meta.state() === 'failed';
    li.classList.toggle('failed', failed);
    body?.update(next);
    placeMeta();
    card?.update(next);
    bar?.update(next);
    if (failed && was && was !== 'failed') shake(li);
  };
  update(m);
  return { el: li, update, loaded: body?.loaded };
}

/**
 * Puts the day separators into the feed and marks the runs: messages of
 * one sender less than RUN_GAP apart sit closer together and only the
 * first shows the author. Separators already in
 * place stay, so the live region does not announce them again.
 */
export function arrange(list) {
  const keep = new Set();
  let day = null;
  let prev = null;
  for (const el of [...list.children]) {
    if (el.classList.contains('day')) continue;
    const ts = Number(el.dataset.ts) || 0;
    const newDay = !!ts && dayKey(ts) !== day;
    if (newDay) {
      day = dayKey(ts);
      let sep = el.previousElementSibling;
      if (!sep?.classList.contains('day') || sep.dataset.day !== day || keep.has(sep)) {
        sep = h('li', { class: 'day', dataset: { day } }, h('span', null));
        el.before(sep);
      }
      const label = formatDay(ts);
      if (sep.firstChild.textContent !== label) sep.firstChild.textContent = label;
      keep.add(sep);
    }
    const from = el.dataset.from;
    // a file and a text next to each other stay apart: they read as two things
    const joins = !!(prev && !newDay && from && from === prev.dataset.from && Math.abs(ts - Number(prev.dataset.ts)) < RUN_GAP
      && (el.dataset.kind === 'file') === (prev.dataset.kind === 'file'));
    el.classList.toggle('cont', joins);
    prev = el.classList.contains('msg') ? el : null;
  }
  for (const sep of list.querySelectorAll(':scope > .day')) if (!keep.has(sep)) sep.remove();
}
