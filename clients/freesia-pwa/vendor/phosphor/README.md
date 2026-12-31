# Phosphor Icons, vendored

[Phosphor Icons](https://phosphoricons.com) 2.1.1 (MIT, see `LICENSE`), taken from the npm package `@phosphor-icons/core` and maintained here as our own code: nothing is pulled in or updated automatically.

Only the icons the client uses are copied, all in the regular weight, into one sprite, `icons.svg`: each upstream file `assets/regular/<name>.svg` becomes `<symbol id="<name>" viewBox="0 0 256 256">` with the same paths. The client shows them with `icon(name)` from `js/ui/dom.js` (`<svg><use href="…/icons.svg#name"></svg>`); they take the text colour through `fill: currentColor` in `css/app.css`.

| Icon | Used for |
|---|---|
| `arrow-left` | Back (mirrored for right-to-left languages) |
| `gear-six` | Settings |
| `address-book` | Contacts |
| `bell-slash` | A chat with notifications off on this device, in the chat list |
| `magnifying-glass` | Search in a chat |
| `dots-three` | Chat menu; the menu of a message; all skin tones |
| `paperclip` | Attach a file |
| `paper-plane-right` | Send (mirrored for right-to-left languages) |
| `file` | A file in the feed, once it is on this device |
| `arrow-down` | Download a file (the round tile); back to the newest messages ("↓") |
| `arrow-up` | The user's own file while it is being sent |
| `download-simple` | Save a file |
| `export` | Share a file on iOS and iPadOS |
| `share-network` | Share a file elsewhere |
| `clock` | The user's own message while it is being sent; the emoji used last |
| `check` | The user's own message, stored on the server |
| `warning-circle` | The user's own message that could not be sent |
| `user` | A direct chat in the chat list |
| `users-three` | A group in the chat list |
| `x` | Close the media viewer |
| `play` | A video in the feed |
| `smiley` | The button that leads to new reactions |
| `plus` | All emoji, after the six offered first |
| `arrow-bend-up-left` | Reply; quote the selected part (mirrored for right-to-left languages) |
| `smiley` | All emoji; go to messages with new reactions |
| `caret-left` | The previous picture or video in the viewer (mirrored for right-to-left languages) |
| `caret-right` | The next picture or video in the viewer (mirrored for right-to-left languages) |

To add an icon: find its name on phosphoricons.com, copy the `<path>` elements of `assets/regular/<name>.svg` from the same package version into a new `<symbol>`, and add a row here. Then raise the `?v=` of the sprite's address in `js/ui/dom.js` (and `VERSION` in `sw.js`): a browser keeps a sprite it once loaded in memory across reloads, and new icons stayed blank after an update.
