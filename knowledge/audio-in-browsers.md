# Audio files in the browser's own player: what plays where

**Situation.** Before changing how the PWA shows audio files (`sniffMedia` in `js/files.js`, `<audio>` in `js/ui/message.js`), or when somebody says a sound file has no player.

**What plays** (8-second samples made with ffmpeg, `<audio>` with a typed blob URL, 2026-12-29):

| File | Chromium pane, Mac | Chrome 145, Android emulator | Safari, iOS 26.4 simulator |
|---|---|---|---|
| mp3 (with and without ID3), m4a (AAC), aac, wav, flac, Ogg Opus | yes | yes (mp3 with ID3 only) | yes |
| Ogg Vorbis | yes | yes | no (error) |
| m4a (ALAC) | no | no | yes |
| Ogg FLAC | yes | not tried | no: no error, length 0 (the player goes on `loadedmetadata` then) |
| aiff | no | no (not recognised by `sniffMedia`) | not tried |

The Vorbis sample came from ffmpeg's own experimental encoder; one from libvorbis was not tried, so "Safari plays no Vorbis" is a hypothesis. Nothing was tried on a real iPhone.

**Essence.**

- `canPlayType(type)` cannot decide whether to show a player: for ALAC in m4a Chromium says "maybe" to `audio/mp4` and then fails. The player is always added and removes itself on its `error` event, or when its length is 0.
- `preload="none"` is wrong for that: Safari then reports the error only after a tap on Play, and shows no length. With `preload="metadata"` both come at once.
- `ftyp` with the brand `M4A ` or `M4B ` is audio; an audio-only mp4 with the brand `isom` cannot be told from a video by its first 32 bytes and still shows as an empty video. The same goes for audio in WebM.
- The type is also what Share hands to the system. Chrome 145 on Android shares an `.m4a` as `audio/x-m4a` or `video/mp4`, and refuses it as `audio/mp4` (`NotAllowedError`, though `canShare()` says yes): hence `audio/x-m4a` in `sniffMedia` and `SHARE_TYPES`. mp3, ogg, opus, wav and flac are shared; `.aac` and `.m4b` were refused under every type tried. After changing a type, press Share on the Android emulator, not only Play.
- 67 players in one chat all worked in Chromium on the Mac and on Android; new messages arriving do not interrupt a playing one.
- Removing the element from the page (leaving the chat) stops the sound by itself; no code is needed.
- On Android the sound goes on in the background, and the media notification shows only "Freesia" and the site's address, neither the file's name nor the chat's.

**Rejected.** An own player with own buttons, one shared player, stopping the other player when a second starts: the author asked for the smallest version with the browser's own means only.

**Source.** Task of 2026-12-29, branch `feature/audio-player`. The author: "of course only with the browser's standard means; make, in a new branch, the most minimal version in code and in features".
