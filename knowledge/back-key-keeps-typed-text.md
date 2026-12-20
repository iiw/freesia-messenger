# A key that leaves a screen must not lose typed text

**Situation.** Before adding a keyboard shortcut (Escape, Alt+Left, a swipe) that goes back or closes a screen in a client, or when a check "does this field hold text" sees text the user never typed.

**Essence.** Until PWA 127 the PWA kept no drafts: leaving a chat threw away what was in its field. The system Back key and a swipe back (Android, a Safari tab on iOS) go through `popstate`, which cannot be refused, so no guard can keep the text there: since PWA 127 the composer keeps the text of each chat in `app.drafts` (memory only, cleared on sign-out) and puts it back when the chat opens again (test/drafts-share.test.js). The Escape guard below still matters on screens other than a chat. The first `escapeGoesBack()` (js/ui/keys.js) checked only `e.target`, so with the focus on the feed, the body or a button, Escape left a chat with an unsent message and the message was lost. A reviewer agent found it; my own checks did not, because they always pressed Escape with the focus in the field.

**Solution.**

- Look at every text field of the current screen, not the event target: `hasTypedText(screen)` in js/ui/keys.js.
- Count only text-like inputs (`text, search, url, email, tel, number, password`) and textareas: a checkbox's `value` is `"on"`.
- Count only what the user changed: `f.value !== f.defaultValue`. A prefilled field (the name in Settings) must not block the key.
- `h()` used to set `value` as a property, which leaves `defaultValue` empty; it now sets `defaultValue` too for inputs and textareas. Any field built another way needs the same.
- Ignore `e.repeat`: a held Escape otherwise leaves one screen per repeat, because the next screen installs its handler at once.
- Keep one handler that goes back: `escapeGoesBack()`. The chat's composer once had two more (a read-only chat, and a draft guard in `desktopKeys()`), each with its own rules: a tablet keyboard went back in a read-only chat and nowhere else. A screen that uses Escape for something else (ending the search in a chat) listens in the capture phase and stops the event.
- Act only where the screen shows a Back button (`header .back`), not on every screen with a non-empty `app.stack`: some screens are reached by `go()` but must be finished (restoring missing chats).

**How to verify.** In the browser pane (see [pwa-browser-testing.md](pwa-browser-testing.md)), type in a field, move the focus away (`blur()`), dispatch a `keydown` Escape on `document.body`: the screen must stay. Repeat with a focused checkbox and with an untouched prefilled field: the screen must go back.

**Source.** Overnight desktop work, 2026-12-13, commit 18e3ab7.
