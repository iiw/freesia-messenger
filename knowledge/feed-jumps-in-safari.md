# A message in the feed jumps when pictures above it load (Safari)

**Situation.** On an iPhone the feed of a chat, scrolled away from its end, moves by itself a few seconds after it opened: a message found by a search slides out of view, or the text the user reads jumps down. In Chrome on the Mac the same steps look fine.

**Essence.**
- Pictures and videos above the view are read from this device and take their real height late. A 98 MB screen recording took about 4 s on an iPhone (the 2026-12-14 recording: file tiles turned into video frames above the message found, and it slid down).
- Chrome keeps the view in place by itself (CSS scroll anchoring, `overflow-anchor: auto`). Safari has no scroll anchoring, so everything below the grown item moves.
- Testing in Chrome therefore proves nothing unless its anchoring is off.

**Solution.** `endKeeper()` in `clients/freesia-pwa/js/ui/feed.js`:
- remembers the item in the middle of the view and its distance from the top of the scroller (`pickAnchor()`, a binary search over `list.children`; a hit test at the centre misses narrow bubbles);
- in `fit()`, which the `ResizeObserver` on the list calls before the frame is painted, puts that item back (`putAnchor()`);
- does not move it while the user's scroll is in flight (less than `SCROLL_REST` since a scroll event the script did not cause): a position set from script stops an iOS fling.

**How to verify** (in the browser pane, Chrome):
```js
const sc = document.querySelector('.chat-scroll');
sc.style.overflowAnchor = 'none'; // behave like Safari
const lis = [...document.querySelectorAll('.feed > li')];
const target = lis[40]; target.scrollIntoView({ block: 'center' });
await new Promise((r) => setTimeout(r, 400)); // let the scroll rest
const before = target.getBoundingClientRect().top;
lis[3].style.paddingBlockStart = '400px';
const sameTask = target.getBoundingClientRect().top; // moved by about 400
await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const nextFrame = target.getBoundingClientRect().top; // equals `before`
```
2026-12-14: before 354, same task 747, next frame 354.

**Source.** The author's screen recording of 2026-12-14: «сообщение перескакивает».
