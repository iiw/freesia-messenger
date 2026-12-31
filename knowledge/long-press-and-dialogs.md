# A dialog opened by a long press or a right click closes at the release

## Situation

A menu opens while the finger is still down (long press) as a modal `<dialog>` with `closedby="any"`, and is gone as soon as the finger lifts. The same with a right click on macOS, where `contextmenu` comes on mousedown: in Safari the menu was gone when the button was let go (0 of 9 stayed). Or a test for a long press passes with a mouse and fails with touch.

## Essence

Light dismiss looks at where the pointer goes down and up. The press began outside the dialog, so its end counts as a tap outside. `pointercancel` is no sign that the finger has gone: the browser sends it when it takes the gesture over, with the finger still down.

## Solution

`modal()` in `clients/freesia-pwa/js/ui/dialogs.js` does it for every dialog: it knows whether a mouse button or a finger is down, and then opens with `closedby="closerequest"` and sets `any` 300 ms after `mouseup`, `touchend` or `touchcancel`. The click that follows a long press is swallowed by the message list's own capturing listener (`messagemenu.js`).

Safari also selects the word under a right click before `contextmenu` arrives. A check "is something selected?" in that handler takes it for the user's own selection and leaves the browser's menu. Ask what was selected at `pointerdown`, and drop Safari's selection once the own menu is open.

Text bubbles open their menu with a tap instead: a long press on text belongs to the system's selection.

## How to verify

Playwright's `click({ button: 'right' })` passes on the broken code: press, wait 400 ms, release (`mouse.down`, `mouse.up`), then look for the dialog. For Safari's selection, select the word in a capturing `contextmenu` listener of the test.

Playwright has no long press by touch: send `Input.dispatchTouchEvent` through `context.newCDPSession(page)` (`touchStart`, wait 600 ms, `touchEnd`) and look for an open dialog a second later.

## Source

Version 2 of the PWA (replies, quotes, reactions), 2026-12-31. Long press checked in the iPhone simulator, the right click found by the check in Safari on a Mac the same day.
