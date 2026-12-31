# A dialog opened by a long press closes when the finger lifts

## Situation

A menu opens while the finger is still down (long press) as a modal `<dialog>` with `closedby="any"`, and is gone as soon as the finger lifts. Or a test for a long press passes with a mouse and fails with touch.

## Essence

Light dismiss looks at where the pointer goes down and up. The press began outside the dialog, so its end counts as a tap outside. `pointercancel` is no sign that the finger has gone: the browser sends it when it takes the gesture over, with the finger still down.

## Solution

`clients/freesia-pwa/js/ui/messagemenu.js`, `messageMenu()`: open with `closedby="closerequest"` and set `any` 300 ms after `touchend` or `touchcancel` (listeners on `document`, `capture`). The click that follows the press is swallowed by the list's own capturing listener.

Text bubbles open their menu with a tap instead: a long press on text belongs to the system's selection.

## How to verify

Playwright has no long press by touch: send `Input.dispatchTouchEvent` through `context.newCDPSession(page)` (`touchStart`, wait 600 ms, `touchEnd`) and look for an open dialog a second later.

## Source

Version 2 of the PWA (replies, quotes, reactions), 2026-12-31. Not checked in Safari then.
