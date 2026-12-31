// The feed of a chat: its messages, older ones as it nears its top, keeping its
// end in view as messages and pictures come, read marks while the user
// can see it, and a message found by a search shown and flashed. A message
// found far back opens a part of the feed around it, read further both
// ways as the user scrolls. The message an answer refers to is shown the
// same way; reactions change the bubble they are on, wherever it is.

import { h, clear, icon, later, keepFocus, finePointer, isolate, chatTitle } from './dom.js';
import { t, tn, formatDay } from '../i18n.js';
import { busy } from './feedback.js';
import { enter, prefersLessMotion } from './motion.js';
import { arrange, contentSig, messageItem, planFeed } from './message.js';
import { messageGestures, messageKeys, messageMenu, messageTools, quoteButton } from './messagemenu.js';
import { usedEmoji } from './emoji.js';
import { FOUND_NAME } from './search.js';

const PAGE = 50;
// How many pages of nothing but reactions are read before the feed shows.
const PAGES_AHEAD = 5;

// The feed counts as at its end this close to it (px).
const AT_END = 80;

// Earlier messages are read when the feed comes this many screens from
// its top, so that a page is usually in before the user gets there.
const EARLY_SCREENS = 3;
// Adding them above the feed moves the scroll position, and on iOS a
// position set from script stops a scroll in flight: they wait until the
// scroll has rested this long (ms), unless the top is half a screen away.
const SCROLL_REST = 150;

// Opening a chat: how long the feed waits for the pictures and videos among
// its last messages to be read from this device and take their shape (ms),
// and for how many of the last file messages.
const MEDIA_WAIT = 250;

const MEDIA_WAIT_COUNT = 12;

// How much of the chips of a message must be below the header and in view to count as seen (px).
const CHIP_SEEN = 16;

/**
 * The scrolling of the feed, in its own scroller (`sc`), never the page's.
 * One rule: when the part of the feed in view changes height (the keyboard
 * opens or closes, the composer grows), its bottom edge stays on the same
 * message; at the end, the feed stays at its end, also when it grows (a
 * picture loads, a message comes). Away from the end, new messages from
 * others count on the round "↓" button, which goes back to the end;
 * reaching the end marks the chat read. Away from the end, the message in
 * the middle of the view stays where it is when the feed above it changes
 * height (a picture or a video takes its shape): Safari does not do this
 * itself. `fit()` applies the rules; the chat screen calls it when the
 * scroller or the composer changes size. While the feed is a part around a
 * message found far back (`complete()` false), it has no end to keep, and
 * "↓" reads the latest messages (`toLatest`).
 */
function endKeeper(app, list, sc, cover, markRead, complete, toLatest) {
  let atEnd = true;
  let ready = false;
  let unseen = 0;
  const distance = () => sc.scrollHeight - sc.clientHeight - sc.scrollTop;
  // the height of the feed in view: the scroller less the composer over it
  const inView = () => sc.clientHeight - cover();
  // Where in the feed its bottom edge in view is (px from the top), kept
  // on every scroll. The browser clamps the scroll when the feed in view
  // grows before fit() runs, so the scroll position alone would be lost.
  let seenHeight = null;
  let edge = 0;
  // The message in the middle of the view, and how far below the top of
  // the scroller it was.
  let anchor = null;
  const topOf = (el) => el.getBoundingClientRect().top - sc.getBoundingClientRect().top;
  const pickAnchor = () => {
    const kids = list.children;
    if (!kids.length) return null;
    const mid = sc.getBoundingClientRect().top + inView() / 2;
    // the first item whose bottom is below the middle, by halves
    let lo = 0;
    let hi = kids.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (kids[m].getBoundingClientRect().bottom < mid) lo = m + 1;
      else hi = m;
    }
    return { el: kids[lo], top: topOf(kids[lo]) };
  };
  const mark = (kept = null) => {
    edge = sc.scrollTop + inView();
    anchor = atEnd ? null : kept || pickAnchor();
  };
  // When the user last moved the feed, and where the script last put it
  // (a scroll event there is not the user's). A position set from script
  // stops a scroll in flight on iOS: the anchor waits until it rests.
  let movedAt = 0;
  let setY = null;
  const putAnchor = () => {
    if (!anchor?.el.isConnected || performance.now() - movedAt < SCROLL_REST) return;
    const d = topOf(anchor.el) - anchor.top;
    if (Math.abs(d) < 1) return;
    sc.scrollTop += d;
    setY = sc.scrollTop;
  };
  const count = h('span', { class: 'badge', hidden: true });
  const toEnd = (smooth) => sc.scrollTo({ top: sc.scrollHeight, behavior: smooth && !prefersLessMotion() ? 'smooth' : 'auto' });
  const jump = h('button', { type: 'button', class: 'icon jump', hidden: true, 'aria-label': t('Go to the latest messages'), title: t('Go to the latest messages'), onpointerdown: keepFocus, onmousedown: keepFocus, onclick: () => (complete() ? toEnd(true) : toLatest()) },
    icon('arrow-down'), count);
  const showJump = () => {
    // a little away from the end the button would only be in the way
    jump.hidden = atEnd || (complete() && !unseen && distance() < 320);
    count.hidden = !unseen;
    count.textContent = String(unseen);
  };
  const reached = () => {
    if (unseen) unseen = 0;
    markRead();
  };
  // A scroll event comes a frame late: the feed may have grown since (a
  // picture loaded), and the page looks away from its end although nobody
  // moved it. Only a move up leaves the end.
  let lastY = 0;
  const onScroll = () => {
    if (!ready || !list.isConnected) return;
    const viewH = inView();
    if (seenHeight !== null && viewH !== seenHeight) {
      // The feed in view changed size and fit() has not run yet. When it
      // grew, this may be the browser clamping the scroll to the new size,
      // not the user: fit() puts the feed back by `edge`. When it shrank,
      // nothing was clamped, and the scroll is the user's, made at the old
      // size.
      const max = sc.scrollHeight - sc.clientHeight;
      if (viewH < seenHeight || sc.scrollTop < max - 1) {
        if (viewH < seenHeight && sc.scrollTop < lastY - 1) atEnd = false;
        edge = sc.scrollTop + seenHeight;
        lastY = sc.scrollTop;
      }
      return;
    }
    const was = atEnd;
    const up = sc.scrollTop < lastY - 1;
    const ours = setY !== null && Math.abs(sc.scrollTop - setY) <= 1;
    if (!ours) movedAt = performance.now();
    setY = null;
    lastY = sc.scrollTop;
    atEnd = complete() && (distance() <= AT_END || (was && !up));
    // a picture may have taken its shape since the script put the anchor
    // where it was: fit() puts it there again
    mark(ours ? anchor : null);
    if (atEnd && (!was || unseen)) reached();
    showJump();
  };
  const fit = () => {
    const now = inView();
    const was = seenHeight;
    seenHeight = now;
    if (!ready || !list.isConnected) return;
    if (atEnd) toEnd(false);
    else if (was !== null && now !== was) sc.scrollTop = edge - now;
    else putAnchor();
    lastY = sc.scrollTop;
    // the message kept in place stays that one while one picture after
    // another takes its shape
    mark(now === was && anchor?.el.isConnected && performance.now() - movedAt >= SCROLL_REST ? anchor : null);
    showJump();
  };
  const ro = new ResizeObserver(fit);
  ro.observe(list);
  sc.addEventListener('scroll', onScroll, { passive: true });
  app.onLeave(() => ro.disconnect());
  /** The script moved the feed: what is in view, or the message `el`, stays where it is from now on. */
  const placed = (el = null) => {
    setY = sc.scrollTop;
    movedAt = -Infinity;
    mark(el && { el, top: topOf(el) });
  };
  return {
    jump,
    fit,
    placed,
    /** Moves to message `el` and flashes it. */
    show(el) {
      const was = atEnd;
      showItem(el, list);
      atEnd = complete() && distance() <= AT_END;
      if (atEnd && !was) reached();
      placed(el);
      showJump();
    },
    /** After the feed was read again: at the end, unless it stays: at the message `el`, or (`true`) where it is. */
    reset(stay) {
      ready = true;
      unseen = 0;
      if (stay) {
        atEnd = complete() && distance() <= AT_END;
        if (atEnd) markRead(); // the message shown is among the last ones
      } else {
        toEnd(false);
        atEnd = true;
        markRead();
      }
      lastY = sc.scrollTop;
      seenHeight = inView();
      placed(stay && stay !== true ? stay : null);
      showJump();
    },
    /** After new messages: `own` the user sent one, `others` how many came from others. */
    added(own, others) {
      if (own || atEnd) {
        toEnd(false);
        atEnd = true;
        reached();
      } else unseen += others;
      showJump();
    },
  };
}

/**
 * The feed of a chat and its "Earlier messages" button, which the feed
 * also presses itself as it nears its top. reload() reads the
 * newest page again (or a part around a message found far back) and
 * rebuilds the feed; refresh() reads the newest page
 * and changes only what changed in it: each message keeps its element by
 * its id (feedKey), so a queued message that was stored is patched in place,
 * new ones are added (and come in with a short animation), and queued ones
 * that were dropped are removed.
 */
export function feedView(app, chatId, { group, focus, startText, cover, writable, onAnswer, reacted, toReaction }) {
  const client = app.client;
  const list = h('ol', { class: 'feed', 'aria-live': 'polite' });
  // A copied part of the feed is the messages' text, one message a line,
  // without the time, the check and the day separators between them.
  list.addEventListener('copy', (e) => {
    const sel = window.getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) return;
    const part = sel.getRangeAt(0).cloneContents();
    for (const el of part.querySelectorAll('.meta, .day, .tile-box, .file-size, .original, .reactions, .msg-tools')) el.remove();
    // a group's author line is "Name:" before the text
    for (const el of part.querySelectorAll('.author')) el.replaceWith(`${el.querySelector('strong')?.textContent ?? el.textContent}: `);
    const rows = part.querySelectorAll('li');
    const text = rows.length
      ? [...rows].map((li) => li.textContent.trim()).filter(Boolean).join('\n')
      : part.textContent;
    if (!text) return;
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  });
  // the feed scrolls in here, under the header and the composer
  const scroller = h('div', { class: 'chat-scroll' });
  const urls = [];
  let left = false;
  app.onLeave(() => {
    left = true;
    urls.forEach((u) => URL.revokeObjectURL(u));
  });
  const items = new Map(); // feedKey -> {el, update, sig, seq}
  // Keys the feed has shown: only messages not seen before come in with an animation.
  const seen = new Set();
  const transfers = new Map(); // file id -> Map of element -> function(transfer event)
  const feed = {
    app, chatId, group, writable,
    /** The buttons beside the bubble `li`. */
    tools: (li) => messageTools(feed, li),
    menu: (m, opts) => messageMenu(feed, m, opts),
    /** The user answers message `m`, or its part `fragment`: the message field takes it from here. */
    answer(m, fragment) {
      const { own, from, text, file } = m;
      let name = m.author?.name ?? null;
      if (!group) try { name = chatTitle(client.getChat(chatId)); } catch { /* the chat is gone */ }
      const contacts = m.author?.confirmed ? m.author.contacts : null;
      onAnswer({ id: m.id, fragment, thumb: file?.thumb, original: { own, from, name, contacts, ...(file ? { file } : { text }) } });
    },
    /** Puts the user's reaction on message `m`, or takes it back. */
    async react(m, emoji, on) {
      const done = await app.run(async () => { await client.react(chatId, m.id, emoji, on); return true; });
      if (done && on) usedEmoji(client, emoji).catch((e) => console.warn('recent emoji', e));
    },
    takenBack: (m) => gone.get(m.seq),
    /** Calls fn with the 'transfer' events of a file while `el` is in the feed. */
    onTransfer(fileId, el, fn) {
      if (!fileId) return;
      if (!transfers.has(fileId)) transfers.set(fileId, new Map());
      transfers.get(fileId).set(el, fn);
    },
    blobURL(bytes, type) {
      const u = URL.createObjectURL(new Blob([bytes], { type }));
      // a file read after the chat was left: nobody would revoke it later
      if (left) URL.revokeObjectURL(u);
      else urls.push(u);
      return u;
    },
  };
  // Reactions taken back that the user has not seen: seq -> [{emoji, from}].
  const gone = new Map();
  const noteGone = ({ seq, emoji, from, on }) => {
    const left = (gone.get(seq) || []).filter((x) => x.emoji !== emoji || x.from !== from);
    gone.set(seq, on ? left : [...left, { emoji, from }]);
  };
  reacted.forEach(noteGone);
  let oldest = Infinity;
  let more = true;
  // The feed holds the chat's latest messages; when it is a part around a
  // message found far back, it does not, and `newestSeq` is its last one.
  let newest = true;
  let newestSeq = -Infinity;
  // An archive attached to the chat (plan 3.8) goes on above its first
  // message, read from the end in pages as the chat is, after a line that
  // marks where it ends.
  let archive = null;
  let archBefore;
  let archMore = false;
  let archLine = null;
  // The first reading of the feed: `built` once its messages are in the
  // list (the screen waits for it, app.ready), then it waits until the
  // screen is on the page (`attached`, app.shown) to scroll to its end or
  // to the message to show, and is `placed`.
  let markBuilt;
  let attach;
  let markPlaced;
  let placeNow = null;
  const built = new Promise((r) => { markBuilt = r; });
  const attached = new Promise((r) => { attach = r; });
  const placed = new Promise((r) => { markPlaced = r; });
  // Messages count as read only while the user can see them: the page is
  // on screen and, on a computer, its window has the focus (a chat left
  // open in a window behind others keeps its count in the tab's title).
  // What was reached meanwhile is marked read when the user comes back.
  const fine = finePointer();
  let owed = false;
  let reactionsOwed = false;
  const away = () => document.visibilityState !== 'visible' || (fine && !document.hasFocus());
  const markRead = () => {
    owed = away();
    if (!owed) client.markRead(chatId).catch((e) => console.warn('markRead', e));
  };
  /** Whether nothing but reactions is unread. */
  const onlyReactions = () => {
    try {
      const chat = client.getChat(chatId);
      return chat.unread > 0 && chat.reacted.reduce((n, x) => n + x.n, 0) === chat.unread;
    } catch { return false; /* the chat is gone */ }
  };
  // The end of the feed was reached: the chat is read, but for reactions on
  // messages further up.
  const markEnd = () => { if (!news.waiting() || !onlyReactions()) markRead(); };
  // The messages with new reactions were seen: the chat is read if nothing
  // else is unread, asked when the user is there (a text may come meanwhile).
  const markReactions = () => {
    reactionsOwed = away();
    if (!reactionsOwed && !news.waiting() && onlyReactions()) markRead();
  };
  const back = () => {
    if (owed) {
      owed = false; // markRead() notes it again if the user is not here yet
      markEnd();
    }
    if (reactionsOwed) markReactions();
  };
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
  app.onLeave(() => {
    window.removeEventListener('focus', back);
    document.removeEventListener('visibilitychange', back);
  });
  const keeper = endKeeper(app, list, scroller, cover, markEnd, () => newest, () => feed.reload());

  messageGestures(app, list, feed);
  const keys = messageKeys(list);
  /** After messages came or went. */
  const settle = () => { arrange(list); keys.look(); };
  const quote = quoteButton(app, list, feed);
  const news = reactionJump(app, scroller, cover, reacted, (seq) => elementOf(seq), (seq) => feed.goTo({ seq }), markReactions);

  const build = (m, key) => {
    const it = messageItem(feed, m);
    it.sig = contentSig(m);
    // archived messages come before every message of the chat
    it.seq = m.archived ? -Infinity : m.seq;
    items.set(key, it);
    seen.add(key);
    return it;
  };

  const loadOlder = async () => {
    const msgs = await client.messages(chatId, { before: oldest === Infinity ? undefined : oldest, limit: PAGE });
    const stored = msgs.filter((m) => m.seq !== null);
    if (stored.length < PAGE) more = false;
    for (const m of stored) oldest = Math.min(oldest, m.seq);
    return msgs;
  };

  const loadNewer = async () => {
    const msgs = await client.messages(chatId, { after: newestSeq, limit: PAGE });
    if (msgs.length < PAGE) newest = true;
    for (const m of msgs) newestSeq = Math.max(newestSeq, m.seq);
    return msgs;
  };

  const loadArchive = async (limit = PAGE) => {
    const msgs = await client.archiveMessages(archive.id, { before: archBefore, limit });
    if (msgs.length) archBefore = msgs[0].n;
    if (!msgs.length || archBefore === 0) archMore = false;
    return msgs;
  };

  // The note on how the key was exchanged (`startText()`, null for none)
  // belongs before the first message: it shows once the feed reaches it,
  // unless an archive goes on above it.
  const startNote = h('p', { class: 'note pill', hidden: true });
  feed.showNote = () => {
    const text = startText();
    startNote.textContent = text ?? '';
    startNote.hidden = more || !!archive?.count || !text;
  };
  const setMore = (v) => {
    more = v;
    olderBtn.hidden = !more && !archMore;
    feed.showNote();
  };

  // The line between an attached archive and the chat.
  const archiveLine = () => h('li', { class: 'archive-line' },
    h('span', { dir: 'auto' }, archive.exported
      ? t('Above: the archive "{title}", exported {date}', { title: isolate(archive.title || ''), date: formatDay(archive.exported) })
      : t('Above: the archive "{title}"', { title: isolate(archive.title || '') })));

  // Resolves once the feed is not being scrolled, or is near its top.
  const scrollRested = () => new Promise((resolve) => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      scroller.removeEventListener('scroll', check);
      resolve();
    };
    const check = () => {
      clearTimeout(timer);
      if (left || scroller.scrollTop < scroller.clientHeight / 2) done();
      else timer = setTimeout(done, SCROLL_REST);
    };
    scroller.addEventListener('scroll', check, { passive: true });
    check();
  });

  const readOlder = (limit) => queue(async () => {
    const fromArchive = !more;
    if (fromArchive && !archMore) return false;
    const msgs = fromArchive ? await loadArchive(limit) : await loadOlder();
    const frag = document.createDocumentFragment();
    for (const { m, key } of planFeed(fromArchive ? msgs : msgs.filter((x) => x.seq !== null))) {
      if (items.has(key)) continue;
      const { el } = build(m, key);
      if (el) frag.append(el);
    }
    if (fromArchive && !archLine) frag.append(archLine = archiveLine());
    await scrollRested();
    // what was on screen stays where it was
    const fromEnd = scroller.scrollHeight - scroller.scrollTop;
    list.insertBefore(frag, list.firstElementChild);
    setMore(more);
    settle();
    scroller.scrollTop = scroller.scrollHeight - fromEnd;
    keeper.placed();
    return true;
  });
  const showOlder = () => busy(olderBtn, () => readOlder()).then((done) => { if (done) nearTop(); }); // not again after a failure
  const olderBtn = h('button', { type: 'button', 'data-variant': 'secondary', class: 'older', onclick: () => showOlder() }, t('Earlier messages'));
  // only once the feed is in place: before that it is at its top
  let following = false;
  placed.then(() => { following = true; nearTop(); });
  function nearTop() {
    if (following && (more || archMore) && !left && scroller.scrollTop < scroller.clientHeight * EARLY_SCREENS) showOlder();
  }
  scroller.addEventListener('scroll', nearTop, { passive: true });

  // A part around a message found far back: the next messages go on below
  // as the feed nears its bottom (nothing on screen moves), until the
  // latest, which come with the queued ones.
  let gettingNewer = false;
  const showNewer = () => {
    gettingNewer = true;
    queue(async () => {
      if (newest || left) return;
      const msgs = await loadNewer();
      const frag = document.createDocumentFragment();
      for (const { m, key } of planFeed(msgs)) {
        if (items.has(key)) continue;
        const { el } = build(m, key);
        if (el) frag.append(el);
      }
      list.append(frag);
      settle();
      if (newest) await doRefresh(true);
    }).then(() => { gettingNewer = false; nearBottom(); });
  };
  function nearBottom() {
    const below = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (following && !newest && !gettingNewer && !left && below < scroller.clientHeight * EARLY_SCREENS) showNewer();
  }
  scroller.addEventListener('scroll', nearBottom, { passive: true });
  placed.then(nearBottom);

  const doReload = async () => {
    oldest = Infinity;
    more = true;
    newest = true;
    newestSeq = -Infinity;
    transfers.clear();
    items.clear();
    archive = await client.chatArchive(chatId);
    archBefore = undefined;
    archMore = !!archive?.count;
    archLine = null;
    let msgs = await loadOlder();
    // reactions take places in a page without a line of their own; after a
    // few pages of them the feed shows, and reads on as it nears its top
    for (let i = 0; more && i < PAGES_AHEAD && msgs.filter((m) => m.shown).length < PAGE / 2; i++) msgs = [...await loadOlder(), ...msgs];
    const found = focus === undefined ? null : Number(focus);
    if (found !== null && more && found < oldest) {
      // A message found far back (a search): a page after it and a page up
      // to it, not every message from it to the end. When the page after
      // it reaches the last page, the two are one feed.
      const after = await client.messages(chatId, { after: found, limit: PAGE });
      if (after.length >= PAGE && after.at(-1).seq < oldest) {
        newest = false;
        newestSeq = after.at(-1).seq;
        msgs = after;
      } else msgs = [...after.filter((m) => m.seq < oldest), ...msgs];
      oldest = found + 1;
      msgs = [...await loadOlder(), ...msgs];
    }
    const focused = list.contains(document.activeElement);
    clear(list);
    const loads = [];
    let at = -1;
    for (const { m, key } of planFeed(msgs)) {
      const { el, loaded } = build(m, key);
      if (el) list.append(el);
      if (m.seq === found) at = loads.length;
      if (loaded) loads.push(loaded);
    }
    setMore(more);
    settle();
    // the pictures in view (at the end, or around the message found) are
    // read from this device and take their shape: wait for them a moment,
    // so that the feed comes in whole
    const near = at < 0 ? loads.slice(-MEDIA_WAIT_COUNT) : loads.slice(Math.max(0, at - MEDIA_WAIT_COUNT / 2), at + MEDIA_WAIT_COUNT / 2);
    await Promise.race([Promise.all(near), later(MEDIA_WAIT)]);
    markBuilt();
    // The screen is put on the page and drawn for its slide in one task:
    // the feed goes to its end in that task (shown()), not a moment later,
    // or the first frames of the slide showed its top.
    let done = false;
    const place = () => {
      if (done) return;
      done = true;
      placeNow = null;
      focus = undefined;
      // the message found, or the next one shown if it is not
      const el = found === null ? null
        : [...list.querySelectorAll('li[data-seq]')].find((li) => li.dataset.seq !== '' && Number(li.dataset.seq) >= found);
      if (el) {
        el.scrollIntoView({ block: 'center' });
        if (focused) focusItem(el);
        keeper.reset(el);
        markPlaced();
        if (toReaction) news.saw(found);
        toReaction = false;
        news.look();
        if (Number(el.dataset.seq) === found) {
          // the search result the user tapped flies to it as the screen
          // comes in (css/app.css), then it flashes
          el.style.viewTransitionName = FOUND_NAME;
          app.settled.then(() => {
            el.style.viewTransitionName = '';
            flash(el);
          });
        }
        return;
      }
      keeper.reset(!newest);
      markPlaced();
      if (toReaction) news.saw(found);
      toReaction = false;
      news.look();
    };
    placeNow = place;
    await attached;
    place();
  };

  /** Shows the later view `m` of a message that the feed has. */
  const patch = (it, key, m) => {
    if (it.sig === contentSig(m)) {
      it.update(m);
      return it;
    }
    // something other than the state changed: a new bubble in its place
    const next = build(m, key);
    if (it.el && next.el) it.el.replaceWith(next.el);
    else it.el?.remove();
    return next;
  };

  const keyOf = (seq) => [...items].find(([, it]) => it.seq === seq)?.[0];
  /** The element of message `seq`: null when it shows nothing, undefined when the feed does not have it. */
  const elementOf = (seq) => items.get(keyOf(seq))?.el;

  /** A reaction was put on message `seq` or taken back: its bubble shows it, wherever in the feed it is. */
  const doTouch = async (seq) => {
    const key = keyOf(seq);
    if (key === undefined || left) return;
    const m = await client.message(chatId, seq);
    const it = items.get(key);
    if (!m || !it) return;
    const next = patch(it, key, m);
    next.seq = seq;
    // the first reaction after all were taken back from a message that is not here
    if (next.el && !next.el.isConnected) await doRefresh();
    else settle();
    news.look();
  };

  // `quiet`: the feed has just been read down to the latest messages, and
  // what it adds are not new arrivals.
  const doRefresh = async (quiet = false) => {
    // a part around a message found far back gets them once read down to them
    if (!newest) return;
    const msgs = await client.messages(chatId, { limit: PAGE });
    const stored = msgs.filter((m) => m.seq !== null);
    let last = -Infinity;
    for (const it of items.values()) if (it.seq !== null && it.seq > last) last = it.seq;
    // A full page with nothing the feed has: messages between the two may
    // be missing, so read the feed again.
    if (stored.length >= PAGE && stored[0].seq > last) return doReload();
    // every stored message from here on is in msgs
    const from = stored.length ? stored[0].seq : Infinity;
    const nodes = [];
    const keep = new Set();
    const fresh = [];
    for (const { m, key, alias } of planFeed(msgs)) {
      keep.add(key);
      let it = items.get(key);
      if (!it && alias && items.has(alias)) {
        // the user's upload became its message: the same bubble
        it = items.get(alias);
        items.delete(alias);
        items.set(key, it);
        seen.add(key);
      }
      if (!it) {
        const isNew = !seen.has(key);
        it = build(m, key);
        if (isNew && it.el) fresh.push({ el: it.el, own: !!m.own });
      } else it = patch(it, key, m);
      it.seq = m.seq;
      if (it.el) nodes.push(it.el);
    }
    for (const [key, it] of items) {
      if (keep.has(key) || (it.seq !== null && it.seq < from)) continue;
      it.el?.remove();
      items.delete(key);
    }
    // The feed is now the older messages, then some of `nodes`. Put
    // `nodes` in order after the older ones, moving only what is out of place.
    const tail = new Set(nodes);
    const boundary = [...list.children].find((el) => tail.has(el)) || null;
    let prev = null;
    for (const n of nodes) {
      if (!prev) { if (n !== boundary) list.insertBefore(n, boundary); }
      else if (prev.nextSibling !== n) prev.after(n);
      prev = n;
    }
    settle();
    if (!quiet) {
      for (const { el } of fresh) enter(el);
      keeper.added(fresh.some((x) => x.own), fresh.filter((x) => !x.own).length);
    }
    news.look();
  };

  // One update at a time, in order; refreshes asked for while one waits are one.
  let chain = Promise.resolve();
  let refreshQueued = false;
  const queue = (fn) => {
    chain = chain.then(fn).catch((e) => console.error('feed', e));
    return chain;
  };
  feed.reload = () => queue(doReload);
  /** After the user sent a message: it shows at the end, read anew when the feed is a part far back. */
  feed.sent = () => (newest ? feed.refresh() : feed.reload());
  feed.refresh = () => {
    if (refreshQueued) return chain;
    refreshQueued = true;
    return queue(() => { refreshQueued = false; return doRefresh(); });
  };

  /**
   * Shows the message an answer refers to ({seq}, {id} while it waits in
   * the queue, {n} in an archive): moves to it and flashes it, reading the
   * part of the feed around it first when it is not there. Resolves with
   * false when one that waited in the queue is gone.
   */
  feed.goTo = async ({ seq = null, id, n, archive: from }) => {
    const key = () => (n !== undefined ? `a:${from ?? archive?.id}:${n}` : seq !== null ? keyOf(seq) : `m:${id}`);
    let el = items.get(key())?.el;
    if (!el && n !== undefined) {
      // an archive is read from its end: down to the message at once
      while (!el && archMore && archBefore > n && !left) {
        const at = archBefore;
        await readOlder(at - n + PAGE);
        el = items.get(key())?.el;
        if (archBefore === at) break; // it could not be read
      }
    } else if (!el && seq !== null) {
      focus = seq;
      return feed.reload();
    }
    if (left) return undefined;
    if (!el) return n !== undefined;
    keeper.show(el);
    return true;
  };

  app.listen('message', (e) => {
    if (e.chatId !== chatId) return;
    const m = e.message;
    if (m.type === 'reaction') {
      if (e.touched != null) {
        if (!m.own) {
          noteGone({ seq: e.touched, emoji: m.text, from: m.from, on: m.on });
          news.add(e.touched);
        }
        queue(() => doTouch(e.touched));
      } else if (m.pending && m.original?.seq != null) queue(() => doTouch(m.original.seq));
    }
    feed.refresh();
  });
  app.listen('sent', (e) => { if (e.chatId === chatId) feed.refresh(); });
  // a queued message or an upload that failed or has to wait: its state changed
  app.listen('error', (e) => {
    if (e.chatId !== chatId) return;
    if (e.reaction && e.seq != null) queue(() => doTouch(e.seq));
    feed.refresh();
  });
  app.listen('warning', (e) => { if (e.chatId === chatId) feed.refresh(); });
  // older messages may have changed too (authorship checked again, files freed)
  app.listen('messages-changed', (e) => { if (e.chatId === chatId) feed.reload(); });
  app.listen('transfer', (e) => {
    if (e.chatId !== chatId) return;
    const fns = transfers.get(e.fileId);
    for (const [el, fn] of fns || []) {
      // a bubble rebuilt or removed hears no more
      if (list.contains(el)) fn(e);
      else fns.delete(el);
    }
    // the upload's message is queued now
    if (e.finished && e.dir === 'up') feed.refresh();
  });

  return { feed, startNote, olderBtn, list, scroller, keeper, over: [keeper.jump, news.el, quote], built, shown: () => { attach(); placeNow?.(); return placed; } };
}

/**
 * The button that leads to messages with reactions the user has not seen,
 * over "↓": {el, add(seq), look()}. `first`: the reactions unread when the
 * chat was opened. Chips in view once the feed rests count as seen; seen()
 * is called once none waits.
 */
function reactionJump(app, sc, cover, first, elementOf, goTo, seen) {
  const waiting = new Set(first.map((x) => x.seq));
  const n = h('span', { class: 'badge' });
  const el = h('button', { type: 'button', class: 'icon jump news', hidden: true, onpointerdown: keepFocus, onmousedown: keepFocus, onclick: () => {
    const seq = [...waiting].at(-1);
    goTo(seq);
    saw(seq);
  } }, icon('smiley'), n);
  const show = () => {
    const label = tn('{n} messages with new reactions', waiting.size);
    el.setAttribute('aria-label', label);
    el.title = label;
    el.hidden = !waiting.size;
    n.textContent = String(waiting.size);
  };
  /** The feed was moved to message `seq` for its reactions. */
  const saw = (seq) => {
    waiting.delete(seq);
    show();
    if (!waiting.size) seen();
  };
  const check = () => {
    if (!waiting.size) return;
    if (document.visibilityState === 'visible') {
      const box = sc.getBoundingClientRect().top;
      const top = box + (parseFloat(getComputedStyle(sc).scrollPaddingTop) || 0); // under the header
      const bottom = box + sc.clientHeight - cover();
      for (const seq of waiting) {
        const li = elementOf(seq);
        // reactions on a message that is not in the chat, all taken back: nothing is left to see
        if (li === null) waiting.delete(seq);
        const r = (li?.querySelector(':scope > .reactions') ?? li)?.getBoundingClientRect();
        if (r?.height && r.bottom - CHIP_SEEN >= top && r.bottom <= bottom + 1) waiting.delete(seq);
      }
    }
    show();
    if (!waiting.size) seen();
  };
  // What the feed flies past was not seen: looked at once it rests.
  let rest;
  const look = () => {
    clearTimeout(rest);
    rest = setTimeout(check, SCROLL_REST);
  };
  app.onLeave(() => clearTimeout(rest));
  sc.addEventListener('scroll', look, { passive: true });
  app.on(document, 'visibilitychange', look);
  return {
    el, look,
    waiting: () => waiting.size > 0,
    add(seq) { waiting.delete(seq); waiting.add(seq); look(); },
    saw,
  };
}

// How long the highlight of a message found stays (ms): longer than its
// fade (msg-flash in css/app.css, 1.6 s), and the whole time where it is
// static (less motion), so a timer ends it, not animationend.
const FLASH_MS = 2000;
const flashTimers = new WeakMap();

/** Gives the keyboard's place in the feed to message `el`. */
function focusItem(el) {
  el.tabIndex = -1;
  el.focus({ preventScroll: true });
}

/**
 * Moves to message `el` of the feed `list` and flashes it. At once, not
 * smoothly: earlier messages read on the way, or a picture that takes its
 * shape, set the scroll position, which ends a smooth scroll halfway.
 */
export function showItem(el, list) {
  el.scrollIntoView({ block: 'center' });
  if (list.contains(document.activeElement)) focusItem(el);
  flash(el);
}

/** The message found by a search: a highlight that fades out (static where the user asked for less motion). */
function flash(el) {
  el.classList.remove('flash');
  // a second search for the same message starts the highlight again
  void el.offsetWidth;
  el.classList.add('flash');
  clearTimeout(flashTimers.get(el));
  flashTimers.set(el, setTimeout(() => el.classList.remove('flash'), FLASH_MS));
}
