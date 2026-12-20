# Avatars drawn from the chat key: research and prototypes

The author's idea (2026-12-13): a small built-in generator draws an SVG avatar from the string a contact is added by, pixels or little people. This folder holds the research behind it and working prototypes of eight styles, plus a crop of one and a group picture.

| File | Purpose |
|---|---|
| `README.md` | This report: findings, prototypes, recommendation, then the full survey of libraries, research and algorithms |
| `avatars.js` | The prototypes: eight styles, a crop (`spriteBust`) and a group picture (`group`), each a pure function from a 32-byte seed to an SVG string, no dependencies, no `style` attributes |
| `vectors.mjs`, `vectors.json` | Test vectors that freeze the drawings: 8 made-up keys, their seeds and the SHA-256 of every style's SVG; `node vectors.mjs` checks the code against them, `--write` makes them anew |
| `cvd.mjs` | How far apart the 12 hues stay for colour-blind eyes (simulated); results under "Colour alone does not tell chats apart" |
| `lookalikes.py` | How likely two chats in one list share their big features; results under "Look-alikes in a long chat list" |
| `gallery.mjs` | Builds `gallery.html` from generated example keys: `node gallery.mjs` |
| `in-app/` | Screenshots of the PWA's chat list on a phone (375 px wide) with six of the styles in place of the letter avatars: `person.png`, `animal.png`, `creature.png`, `pixels.png`, `sprite.png`, and `group.png` (`person` for contacts, `group` for the two groups). Made by drawing over the avatars in the page, not by a change to the client; the test chats are seeded by their names here, real ones would be by their keys |
| `gallery.html` | The examples: 48 of each style, a chat list at 40 px, 24 px icons, two keys one bit apart. Open it in a browser |
| `compare.jpg` | The same six example chats in every style, side by side (the first table of `gallery.html`) |

Nothing here is part of a client yet, and nothing changes the protocol: both sides of a chat derive the same picture from the key they already share.

![The same six chats in every style](compare.jpg)

## Findings in short

1. **Ready libraries.** Only two fit as they are, Jdenticon (MIT, 9.4 KB) and minidenticons (MIT, 864 B), both geometric identicons with about 18 bits of visible structure. Every library of people or characters fails at least one condition:
   - DiceBear: its styles are other people's art under CC BY or their own terms; even the CC0 ones are recognisably someone's drawings;
   - Multiavatar: a custom licence that forbids reusing its art;
   - Boring Avatars: needs React;
   - RoboHash, Gravatar, MonsterID, Wavatars: server-side, and the art belongs to several artists.
2. **Algorithms are easy to write ourselves.** Mirrored pixel grids, Don Park's 9-block quilt and part-based characters are each 50 to 200 lines (see "Algorithms worth reimplementing" below, and `avatars.js`).
3. **A picture is a recognition aid, not a key check.** The CHI 2017 study of 661 people (Tan et al.) found that people missed 54 to 67% of look-alike attacks on generated pictures (unicorns), against 6% for word sentences and 21% for hex. Freesia's avatar should help tell chats apart at a glance and must not be presented as proof that a key is right: anyone who can choose a key can search for a look-alike.
4. **Bits.** No study gives a "bits per picture" for hand-made generators. Studies and libraries agree that people compare the overall shape and colour, so 5 to 7 big features with a few variants each (about 15 to 25 distinguishable bits) is the useful size; more variation is wasted.

## The prototypes

All styles take `seed = SHA-256("freesia/avatar/v1" || chat key)` and read every choice as a remainder of that 256-bit number, so no bit is used twice and every choice is uniform (except `group`, whose three people read turned copies of one seed, see its row).

| Style | What it draws | Distinct pictures (about) | Notes |
|---|---|---|---|
| `pixels` | 5x5 grid mirrored around its middle column, one of 12 hues on a tint of the same hue | 360,000 (18.5 bits) | Grids with fewer than 5 or more than 11 of the 15 free cells are redrawn from the next choices |
| `quilt` | 3x3 tiles after Don Park's identicon: one tile for the corners, one for the sides, each turned a quarter at every position, a symmetric middle | 210,000 (17.7 bits; 1.3 million choices, but many tiles look the same turned) | Our own table of 12 tiles |
| `person` | A person from the shoulders up: 6 skin tones, 4 head shapes, 8 hair styles in 8 colours (two of them not natural), eyes, brows, mouth, glasses, beard or moustache, neckline, blush, background and clothes in 12 hues | about 1.3 billion (30 bits) | Hair, colours and glasses are what a person notices at 40 px |
| `creature` | A friendly blob: 12 body hues, 4 shapes, 1 to 3 eyes in 3 sizes, 5 mouths, on top ears, horns, antennae, a tuft, spikes, a sprout, one horn or nothing, spots or stripes, a belly | 726,000 (19.5 bits; 302,000 with the first five tops and no stripes) | No skin tones or genders: nobody is "drawn as" anything |
| `animal` | The head of a cat, bear, fox, rabbit, dog, mouse, panda, frog, owl, pig, koala or lion: 8 fur colours (a frog, pig, koala and lion two of their own, a panda its black and white), 12 background hues, eyes, mouth (an owl a beak), a patch around an eye or a blaze on the forehead, and a bow, a scarf or glasses half of the time | about 128,000 (17 bits; counted from the drawings) | Fewer bits than the others except `emoji`, but the animal is what one remembers; dark fur gets light features. Twelve animals instead of the first eight lower the look-alike chance below |
| `sprite` | A little person in pixels, head to feet, on a 12x12 grid mirrored in the middle: 6 hair styles in 8 colours, 6 skin tones, a shirt in 12 hues (plain, striped or with a collar), trousers in 4 colours, a hat or glasses, a pale background | 647,000 (19.3 bits; every seed the code can produce enumerated: 107 head looks, since a hat hides the hair style and a bald head has no hair colour, x 6 skins x 12 shirts x 3 patterns x 4 trousers x 7 backgrounds) | The author's two ideas in one, pixels and little people; drawn as rows of rects with `crispEdges`, 1.4 to 1.9 KB |
| `spriteBust` | The same `sprite` from the shoulders up (only the view box differs), so the face is twice as large | about the same as `sprite` (the trousers still show at the bottom edge; only the shoes, always dark, are cut off) | Reads better than `sprite` at 40 px and 24 px; the same person as the full figure, so a chat's header could show the whole sprite and the list its bust |
| `group` | A group's picture: three people from `person`, two behind and one in front, on one background | three `person`s (far more than needed) | For the group's own row in the chat list; the prototype takes the three seeds by turning the seed's bytes, a client would use three labelled hashes of the group key |
| `emoji` | One of 84 emoji (animals, plants, fruit, things; no faces, hands or flags) on one of 12 pale colours, drawn by the system's emoji font | 1,008 (10 bits) | Next to no code and everyone can name it, but repeats are common (48 examples show the same duck three times) and the picture differs between iPhone, Android and Windows |
| `shapes` | A Bauhaus-like composition: a big circle leaning to one side, a turned square, triangle, half circle or ring opposite it, a dot or a bar | 160,000 (17.3 bits; the 12 palette starts give only 3 sets of four hues, and some turns repeat) | Four hues a quarter of the colour circle apart |

The drawing of every style is ours, made of circles, ellipses, Bézier curves and polygons, under the repository's MIT licence. Colours are chosen in OKLCH so that equal steps look equal, and converted to sRGB hex in the code, so the SVG needs no CSS.

What the gallery shows (checked in a browser, 2026-12-13): every style stays readable at 40 px in a chat list. `person`, `animal` and `creature` are the easiest to tell apart and to remember. `pixels` and `quilt` lose their detail at 24 px but keep their colour. Two keys one bit apart give unrelated pictures in every style.

## Recommendation

1. **One picture per chat, the same on both sides.** It comes from the chat's key, so it belongs to the pair, not to the person: Alice and Bob see the same picture for their chat, and Bob looks different in Carol's chat. This keeps chats unlinkable and needs nothing new in the protocol. For a group: one picture from the group key for the group (`group` shows three people for it), and, if wanted, a small one per member from the group key and the member's id.
2. **Start with `person`, `animal` and `creature`**, perhaps as a choice in Settings ("People", "Animals", "Creatures"), with `sprite` (little people in pixels) or `pixels` as a fourth. People recognise faces best; animals and creatures avoid every question of skin tone or gender. `animal` has the fewest variants of the three (about 128,000, and since its choices are not equally likely, about 24 repeated pairs are expected among 1,000 keys), so two chats of one person meet the same animal more often; adding species is the cheapest way to grow it (the first eight animals gave 112,000, the twelve now 128,000).
3. **Freeze the drawing with test vectors** before the first release that shows avatars: seed bytes and the expected SVG string, like the protocol's vectors, so that a later change of the code cannot change everyone's pictures. `vectors.mjs` shows the shape (a hash of the SVG instead of the whole string keeps the file small); changing a stroke width from 1.2 to 1.25 (it is shared by glasses and other details in several styles) fails 18 of its 80 checks. A new design gets a new label (`freesia/avatar/v2`).
4. **In the PWA** the SVG string can be parsed with `DOMParser` (`image/svg+xml`) and inserted as a node: it holds presentation attributes only, which the CSP allows, and no user text. It is cheap enough to draw on every render, with no cache: in Node one picture takes 1 to 16 µs (emoji fastest, `group` slowest) plus about 9 µs for the seed's SHA-256; in the browser, parsing and inserting 200 pictures at 40 px took about 40 µs each for `pixels`, 70 µs for `person` and `creature` and 180 µs for `group` (measured 2026-12-13 on a Mac, so a list of 100 chats costs under 20 ms).
5. **Do not call it verification.** The safety check of a chat stays what it is (the key exchanged in person or as text).
6. **Keep it decorative for screen readers**, as the letter avatar is today (`chat-icon` in `js/ui/chats.js` has `aria-hidden="true"`): the name stands next to the picture, and a spoken "a fox with glasses" before every chat would only slow the list down. The prototypes' SVG strings do carry `role="img"` and an `aria-label` naming the style (for the gallery); inside the client the `aria-hidden` wrapper hides them, or the two attributes can be dropped.

## Colour alone does not tell chats apart

`cvd.mjs` takes the 12 hues the prototypes use (30° apart in OKLCh), simulates the three kinds of full colour blindness (Machado et al. 2009) and measures the distance between every two hues in OKLab, where about 0.02 is just noticeable:

| Colours | Normal vision | Protanopia | Deuteranopia | Tritanopia |
|---|---|---|---|---|
| Pale backgrounds (L 0.9, C 0.06), as in `person` | closest pair 0.025, none under 0.02 | 5 of 66 pairs under 0.02 | 14 of 66 | 8 of 66 |
| Mid colours (L 0.7, C 0.12) | closest 0.061 | none | 4 of 66 | 3 of 66 |

So even for normal vision two neighbouring pale backgrounds are only just apart, and for about one man in 12 (red-green colour blindness) a fifth of the pairs look the same. The shape must carry the difference (face, hair, ears, pattern); colour only helps. This is one more reason for part-based styles over coloured initials or single-colour glyphs, and for keeping strong colours on the big features (hair, clothes, the creature's body) rather than on the background. Measured 2026-12-13.

## Look-alikes in a long chat list

Millions of distinct pictures do not mean a list without look-alikes: at a glance people see only the big features. `lookalikes.py` takes the features a glance at 40 px catches (a judgement, listed per style) and estimates, by the birthday formula, how likely at least one pair in a list of n chats shares all of them:

| Style (big features) | Same big features | 20 chats | 50 chats | 100 chats |
|---|---|---|---|---|
| `person` (hair style, hair colour, skin, background, glasses or not) | 1 in 8,900 | 2% | 13% | 43% |
| `sprite` (hair style, hair colour, skin, shirt hue, hat, glasses or nothing) | 1 in 10,400 | 2% | 11% | 38% |
| `animal` (animal, fur, background, bow, scarf, glasses or nothing) | 1 in 1,300 (1 in 1,000 with the first eight animals) | 13% | 60% | 98% |
| `creature` (body hue, shape, number of eyes, what is on top) | 1 in 1,000 (1 in 640 with the first five tops) | 17% | 70% | 99% |
| `emoji` (the emoji) | 1 in 84 | 90% | 100% | 100% |

Such a pair still differs in the small features (eyes, mouth, spots), so it is a pair to look at twice, not two equal pictures; and the name always stands next to the picture. In a list of 50 chats `person` and `sprite` rarely give such a pair, while `emoji` almost always does. To make `animal` or `creature` hold up in long lists, give more choices to their big features (more animals, a second body colour), not to the small ones. Estimated 2026-12-13.

## In the chat list

How six styles look in the PWA's chat list today (the same five test chats; `group.png` draws the two groups with `group` and the contacts with `person`):

| `person` | `animal` | `creature` | `pixels` | `sprite` | `group` |
|---|---|---|---|---|---|
| ![person](in-app/person.png) | ![animal](in-app/animal.png) | ![creature](in-app/creature.png) | ![pixels](in-app/pixels.png) | ![sprite](in-app/sprite.png) | ![group](in-app/group.png) |

At 40 px the whole-body `sprite` leaves its faces a few pixels wide; the head-and-shoulders styles read better at that size. `spriteBust` is that crop: the same person from the shoulders up, in the gallery next to `sprite`.

## What other private messengers draw

Checked in each app's source on 2026-12-13 (an agent read the files; the Signal, Delta Chat, Briar and Cwtch claims were then re-read in the sources linked). "Not verified" marks what was taken from memory.

| App | Default avatar | Derived from | A picture of one's own, seen by peers | Source |
|---|---|---|---|---|
| Briar | Identicon, 9x9 grid mirrored, one RGB colour | The author id (a hash over the name and the public key) | Yes, since 2020; the identicon stays as the fallback | https://github.com/briar/briar/blob/master/briar-android/src/main/java/im/delight/android/identicons/Identicon.java |
| qTox | Identicon, 5x5 mirrored, two colours; only with "show identicons" on, else a silhouette | SHA-256 of the Tox public key | Yes | https://github.com/TokTok/qTox/blob/master/src/widget/tool/identicon.cpp |
| Cwtch | One of 50 drawn creatures; groups one of 60 landmarks | One byte of the onion address (agent's reading of the code, not re-read); the code calls it "temporary until we do real picture selection" | Yes, behind experiments | https://pkg.go.dev/git.openprivacy.ca/cwtch.im/autobindings/utils |
| SimpleX Chat | The same person icon for everyone | Nothing | Yes, in the profile | https://github.com/simplex-chat/simplex-chat/blob/master/apps/ios/Shared/Views/Helpers/ProfileImage.swift |
| Session | Initials on one of 7 colours | SHA-512 of the public key | Yes (not verified) | https://github.com/session-foundation/session-desktop/blob/dev/ts/components/avatar/AvatarPlaceHolder/AvatarPlaceHolder.tsx |
| Delta Chat | Initials on a colour, hue from SHA-1, OKLCh | The OpenPGP key's fingerprint (the e-mail address before 2025-08); groups by group id | Yes, in a message header | https://github.com/chatmail/core/blob/main/src/color.rs , https://github.com/chatmail/core/pull/7134 |
| Threema | Initials on one of 16 colours | SHA-256 of the Threema ID | Yes (not verified) | https://github.com/threema-ch/threema-android/blob/main/app/src/main/java/ch/threema/data/datatypes/IdColor.kt |
| Signal | Initials on one of 12 colours | SHA-256 of the account id; call links: the first byte of the link's root key, not hashed | Yes, encrypted with a profile key | https://github.com/signalapp/Signal-Android/blob/main/app/src/main/java/org/thoughtcrime/securesms/conversation/colors/AvatarColorHash.kt |
| Wire | Initials on the user's accent colour | Random at sign-up, user can change | Yes (not verified) | https://github.com/wireapp/wire-webapp/blob/main/apps/webapp/src/script/auth/util/accentColor.ts |
| Element (Matrix) | Initial on one of 6 colours | Sum of the Matrix id's character codes | Yes, unencrypted on the server | https://github.com/element-hq/compound-web/blob/main/src/components/Avatar/useIdColorHash.ts |
| Jami | Initial on one of 16 colours | MD5 of the contact URI | Yes (not verified) | https://git.jami.net/savoirfairelinux/jami-client-android |
| Keybase | One fixed placeholder | Nothing | Yes, public | https://github.com/keybase/client/blob/master/shared/common-adapters/avatar/index.tsx |
| Status | Was a 5x5 identicon and a three-word name; now initials, a colour ring and an "emoji hash" | MD5 of the public key (identicon); slices of the key (ring, 14 emoji) | Yes | https://github.com/status-im/status-go/tree/develop/internal/protocol/identity |
| Berty | First letter on a colour | SHA3-256 of the public key, a 256-step palette | Not verified | https://github.com/berty/berty/blob/master/js/packages/components/avatars.tsx |

What this teaches for Freesia:

1. **Cwtch is the nearest precedent**: a drawn picture, not an identicon, chosen from key material. With 50 pictures chosen by one byte, contacts often share a creature, and its own code calls the choice temporary. Freesia's styles have 10 to 30 bits, not 6.
2. **Briar and qTox started with identicons from the key and then let users upload pictures**; the generated one became the fallback. Freesia has no profiles, so the generated picture would stay the only one, which is a reason to make it pleasant, not only distinct.
3. **Status was criticised in 2020 for identicons and three-word names that were hard to tell apart and English-only** (https://discuss.status.app/t/profile-avatars-an-exploration/1948) and moved to initials with a key-derived colour ring (2022–2023, https://github.com/status-im/status-go/pull/3513; the timeline is the agent's reading).
4. **Delta Chat changed its colour mapping twice in 2025**, recolouring every contact for every user (PR 7134 above). Freeze the drawing with test vectors and a version label, as recommended below.
5. **Signal colours call links from the first byte of the secret itself.** For a chat key, which is a secret, the picture must come through a hash with its own label (`"freesia/avatar/v1"`), as here, never from raw key bytes.
6. **Most apps stop at initials on 6 to 16 colours** (3 to 4 bits). Freesia's current letter avatars, coloured from the chat id, already match that common default.

## Seeing the ready libraries

Their own pages show them live; nothing of theirs is copied here.

| Library | Where to see it |
|---|---|
| Jdenticon | https://jdenticon.com |
| minidenticons | https://laurentpayot.github.io/minidenticons/ |
| DiceBear (every style, with its licence) | https://www.dicebear.com/styles/ and https://www.dicebear.com/playground/ |
| Boring Avatars | https://boringavatars.com |
| Multiavatar | https://multiavatar.com |
| RoboHash | https://github.com/e1ven/Robohash (its site robohash.org answered 502 on 2026-12-13) |
| GitHub identicons | https://github.blog/2013-08-14-identicons/ |
| Ethereum blockies | https://github.com/ethereum/blockies |

## Checks made

`node gallery.mjs` draws every style; a run over 1,000 example keys (`"check 0"` to `"check 999"`, re-run on 2026-12-13 after the last changes) found no `NaN`, `undefined` or `style=` in any picture, pictures of 0.2 to 1.9 KB (`group`, three people in one, up to 4.6 KB), and 998 to 1,000 different pictures per 1,000 keys in every style but `animal` (978; 971 with the first eight animals) and `emoji` (639: with 1,008 pictures, a repeat is likely once there are about 40 chats). `node vectors.mjs` passes; every style's picture count in the table was checked by enumerating the choices (an independent agent, the same day).

## Open questions for the author

Answered on 2026-12-13, and built into the PWA (`clients/freesia-pwa/js/avatar.js`): the picture belongs to the chat (question 1); `person` only, so there is nothing to switch (question 2); a group has its picture and a small one per member (question 3); the console client shows nothing (question 4). The PWA takes its seed with BLAKE2b keyed with the chat's secret (`H("freesia/avatar/v1", 32, secret)`, synchronous with the libsodium it already has) instead of the SHA-256 of `seedFrom()` here, and a group's three people and its background from four labelled seeds (`freesia/avatar/v1/group/0` to `3`) instead of the turned bytes of `group()` here; the drawing of `person` is the same.


1. Is a picture of the chat, the same for both sides, what you want, or should each person have one picture everywhere? The latter needs the protocol: a member's picture would have to be derived from something the person sends, or sent itself.
2. Which styles, and should the user be able to switch style on their device?
3. Groups: a picture for the group only, or also a small one next to each member's name?
4. The console client: no pictures; but it could show the style's colour or nothing at all.

## Sources

Survey made on 2026-12-13 by reading each project's repository, licence file and npm metadata, DiceBear's licence page, and the papers below (PDFs read as text). The rest of this file is that survey, as written then. "Unknown" means a fact could not be confirmed.

## Summary table

| Name | Code licence | Art licence | Output | Size / deps | Seed to picture | Offline in browser | Last release / activity | Fit for Freesia |
|---|---|---|---|---|---|---|---|---|
| Don Park identicon (2007) | MIT | MIT (no separate art; shapes are in code) | Java AWT image; JS canvas port | Java servlet; archival repo | 32-bit code (first 4 bytes of SHA-1 of IP + salt): 17 shape bits, 15 colour bits | Algorithm yes; code is Java | Code from 2007-2012, repo archival | Algorithm worth reimplementing; code not usable as-is |
| GitHub identicons | GitHub's code is not published | n/a | PNG (server) | n/a | MD5 of user ID: 15 pattern bits (5x5 mirrored), colour from last 28 bits | n/a | Blog post 2013 | Algorithm worth reimplementing |
| dgraham/identicon (Rust port of GitHub's) | MIT | n/a | PNG | Rust, `image` crate | as GitHub | n/a | v0.1.1 (2015), repo active 2026 | Reference only |
| identicon.js | BSD-2-Clause | n/a | PNG (data URI) or SVG string | ~32 KB unpacked, no deps | Hex hash >= 15 chars: 15 parity bits + hue from last 7 hex digits | Yes | 2.3.3, last push 2022 | No: SVG uses `style=` attributes (CSP) |
| Jdenticon | MIT | n/a (shapes in code) | SVG string, SVG DOM, canvas | 9.4 KB min, no browser deps | SHA-1 (built in) or a given hex hash; ~18 bits of structure + 28-bit hue (nominal) | Yes | 3.3.0 (2024-05) | Good candidate, or reimplement the idea |
| minidenticons | MIT | n/a | SVG string (+ custom element) | 864 B min, no deps | 32-bit FNV-like string hash: 15 pattern bits + 1 of 9 hues (~18 bits) | Yes | 4.2.1 (2024-03) | Good; tiny; too few bits, overlapping bits |
| Ethereum blockies | WTFPL (README); `package.json` says MIT | n/a | canvas only | 1.4 KB min, no deps | String folded into 128-bit xorshift state; 8x8 mirrored, 3 states/cell (~46-51 bits) + 3 random HSL colours | Yes | ethereum/blockies archived (2022); original download13 (2020) | Idea good; canvas only; licence ambiguous |
| Jazzicon (MetaMask) | ISC | n/a (10 fixed colours) | SVG inside a `div` | deps `color`, `mersenne-twister` | Numeric 32-bit seed into Mersenne Twister; 3 rotated squares + bg | Yes | @metamask/jazzicon 2.0.0 (repo active 2026) | No: 32-bit seed, deps, sets inline styles via CSSOM |
| hashicon (Emerald) | Apache-2.0 | n/a (254 hand-picked figures in code) | canvas | deps `@stablelib/blake2s` (+ optional `js-sha3`) | Keyed BLAKE2s-128 -> 8 x uint16: hue, sat, light, shift, alpha, 1 of 254 figures | Yes | 0.5.2 (2022) | No: canvas, deps; idea (isometric cube) is nice |
| Gravatar identicon / monsterid / wavatar / retro / robohash | Closed service | Not stated | PNG from server | Network | SHA-256 of e-mail (MD5 historically) | No | Live service | No: network, sends a hash off device |
| RoboHash | MIT | Per set: CC-BY-3.0/4.0, CC-BY-3.0, CC-BY-4.0, "Free for personal and commercial use", CC0 | PNG/JPEG (Python, Pillow) | Python server | SHA-512 split into 11 chunks; chunk mod N picks set, colour, each part | No (server) | Maintenance mode; repo active 2026 | No: server-side, third-party art |
| MonsterID | MIT | MIT (graphics by the code author) | PNG (PHP GD) | PHP | First 24 bits of MD5 seed PHP `rand()`; 5x5x5x15x15x10 = 281,250 part combos + random RGB | No (PHP) | 2007 code, repo 2019 | No (PHP, PNG parts); MIT art could be traced but is someone's style |
| Wavatars | GPL per author's comment (version unknown) | same | PNG (PHP GD) | WordPress plugin | 956,384 shapes x 57,600 colour combos (author's numbers) | No | Deprecated 2008 | No |
| DiceBear | MIT (core 11.2.0, no deps) | Per style: 50 CC0 1.0, 14 CC BY 4.0, 1 MIT, 4 "artist's own terms" | SVG string / data URI | core 585 KB unpacked; all styles JSON 10.5 MB | Per attribute: FNV-1a-32(seed + ":" + key) -> Mulberry32 -> float; total = product of variants (e.g. pixel-art ~2^33 nominal) | Yes (library); also has a network API (avoid) | 11.2.0 (2026-12) | Possible with a CC0 style vendored as JSON; but it is someone's art; ESM/TS sources |
| Multiavatar | "Multiavatar License v1.0" (custom, restrictive) | same custom licence | SVG string | 68 KB min, SHA-256 built in | SHA-256 hex -> digits only -> first 12 digits -> 6 x 00..99 scaled to 0..47; 48^6 = 12.2e9 | Yes | 1.0.7 (2022) | No: licence is not MIT-compatible and restricts reuse of the art |
| Boring Avatars | MIT | n/a (geometric) | SVG (React components) | React >= 18 peer dep | Java `hashCode` (31 bits); features from decimal digits of that number | Yes | 2.0.4 (2025) | No as a library (React); geometric ideas are reusable |
| Bean Heads (Big Heads) | MIT | MIT (author asks not to re-sell) | SVG (React components) | React | No seed in the README: 17 enumerated props to be chosen by the caller | Yes | not checked | No as a library (React); one artist's look |
| React Nice Avatar | MIT | Not stated (Micah, Figma "Avatar Illustration System") | SVG (React component) | React | `genConfig(string)`: deterministic from any string | Yes | 1.5.0 on npm; repo updated 2024-07 | No: React, art licence unclear |
| Urbit sigils | MIT | Not stated | SVG | not checked | One hand-drawn tile per name syllable (512 tiles), 2x2 grid: 2^32 sigils | Yes | @urbit/sigil-js 2.2.0 | Pattern only (glyph per byte); 32 bits |
| Unicornify | MIT (go-unicornify) | MIT (procedural) | PNG (Go server) | Go | Seeded PRNG sets ~dozens of unicorn parameters (~2,854 bits per CHI'17 estimate) | No | Last push 2023 | No; worst in the CHI'17 study |
| Vash | AGPL-3.0 | procedural | PNG (Java) | Java | Seeded expression tree (Random Art family), ~5,438 bits per CHI'17 estimate | No | 2011 | No: AGPL, Java |
| OpenSSH randomart (drunken bishop) | OpenSSH BSD-style (not checked file by file) | n/a | ASCII 17x9 | n/a | 128-bit MD5 fingerprint (now SHA-256) -> 64 moves of 2 bits | Algorithm trivial | Ships in OpenSSH | Algorithm only; not an avatar |
| Telegram key visualisation | n/a | n/a | Picture (secret chats); 4 emoji (calls) | n/a | Secret chats: 128 bits of SHA-1(initial key) + 160 bits of SHA-256(layer-46 key) = 288 bits. Calls: SHA-256(key \|\| g_a) -> 4 x 64-bit mod 333 emoji (~33.5 bits) | n/a | n/a | Design reference |
| Signal safety numbers | AGPL-3.0 (libsignal) | n/a | 60 digits + QR code | n/a | 5200 x SHA-512 per side; 30 bytes -> 6 x (5 bytes mod 100000) = 30 digits per side (~99.7 bits) | n/a | n/a | Design reference |

## Identicons

### Don Park's identicon (2007)

- Links: original post "Visual Security: 9-block IP Identification" (2007-01-18), archived at
  https://web.archive.org/web/20080703155519/http:/www.docuverse.com/blog/donpark/2007/01/18/visual-security-9-block-ip-identification ;
  code https://github.com/donpark/identicon (archival copy).
- Licence: MIT, stated in the repository README ("Copyright (c) 2007-2012 Don Park"). No separate artwork: the 16 patch shapes are polygons in code.
- Output: Java `BufferedImage` (servlet renders PNG); the repo also has a small canvas JS port (`identicon-canvas/`).
- Seed mapping (from `NineBlockIdenticonRenderer2.java`, `IdenticonUtil.java`): a 32-bit code = first four bytes of SHA-1(masked IP + salt). Bits: 0-1 centre patch (1 of 4 symmetric types), 2 centre invert, 3-6 corner patch (1 of 16), 7 corner invert, 8-9 corner rotation, 10-13 side patch (1 of 16), 14 side invert, 15-16 side rotation, then 5 bits each of blue, green, red. So 17 shape bits + 15 colour bits = 2^32 nominal pictures. A 3x3 "quilt": one centre, four corners (same patch rotated 0/90/180/270), four sides (same patch rotated). Patches are polygons on a 5x5 vertex lattice.
- Browser/offline: the algorithm, yes; the code is Java.
- Maintenance: archival; the README points to a third-party Maven port.
- Verdict: the best-documented "tile quilt" algorithm; reimplement it in 60 lines of JS with our own patch table. Do not use the code.

### GitHub identicons (2013)

- Link: "Identicons!" https://github.blog/2013-08-14-identicons/ ; GitHub's own code is not published. Faithful port by a GitHub engineer: https://github.com/dgraham/identicon (Rust, MIT, v0.1.1 2015). JS port: https://github.com/stewartlord/identicon.js (BSD-2-Clause, 2.3.3, last push 2022).
- Output: PNG (GitHub, Rust port); identicon.js gives PNG data URI or SVG string.
- Seed mapping (from dgraham/identicon `lib.rs`): MD5 of the user ID. The 5x5 sprite is mirrored around the centre column, so only 15 cells are free: the first 15 nibbles of the hash, cell painted if the nibble is even. Colour: hue from 12 bits (bytes 12-13), saturation and lightness from bytes 14-15 mapped into narrow ranges (65-sat%, 75-lum% with sat, lum in 0..20). Background fixed light grey. So 15 pattern bits + about 28 colour bits nominal, but only a handful of colours are distinguishable at avatar size: in practice about 15 + 3-4 bits.
- identicon.js: needs a hex hash of at least 15 characters; parity of the first 15 hex digits paints cells; hue = last 7 hex digits / 0xfffffff. Its SVG output puts colours in `style='...'` attributes, which a strict CSP blocks.
- Verdict: the simplest well-known algorithm; easy to reimplement. Too few pattern bits to be more than a decoration.

### Jdenticon

- Link: https://github.com/dmester/jdenticon ; npm `jdenticon`.
- Licence: MIT (code). No separate art: 14 centre shapes and 4 outer shapes are drawn in code (`src/renderer/shapes.js`).
- Output: SVG string (`toSvg`), SVG DOM element, or canvas. The SVG writer uses `fill="..."` presentation attributes, not `style=`, so it is CSP-friendly.
- Size/deps: `dist/jdenticon.min.js` 9,373 bytes; browser build has no dependencies (`canvas-renderer` is only for Node).
- Seed mapping (`iconGenerator.js`, `hashUtils.js`, `colorTheme.js`): input is hashed with a built-in SHA-1 unless it is already a hex string of at least 11 characters. Hex digits drive: digit 1 = centre shape (mod 14), digit 2 = side shape (mod 4), digit 3 = side rotation, digit 4 = corner shape, digit 5 = corner rotation, digits 8-10 = which of 5 theme colours each group uses, last 7 hex digits = hue (28 bits). Layout: 4x4 cells; 8 side cells, 4 corners, 4 centre cells, each group rotated around the centre (rotational, not mirror, symmetry). Colour theme per hue: dark grey, mid colour, light grey, light colour, dark colour; combinations "dark grey + dark colour" and "light grey + light colour" are forbidden (replaced by mid colour) to keep contrast. Lightness is corrected per hue (`correctedHsl`, table of perceived mid-lightness per sixth of the hue circle). About 14 x 16 x 16 x ~100 colour picks ~ 2^18.5 structures, plus hue.
- Offline: yes.
- Maintenance: 3.3.0, May 2024.
- Verdict: the most polished geometric identicon; MIT, small, no deps, CSP-friendly SVG. Could be vendored as one file, but it is UMD/ESM with SHA-1 inside; reimplementing its ideas on top of our own SHA-256 bytes is equally short. Bits used are few and partly overlapping (hex digits reused).

### minidenticons

- Link: https://github.com/laurentpayot/minidenticons ; npm `minidenticons`.
- Licence: MIT.
- Output: SVG string; optional `<minidenticon-svg>` custom element (sets `innerHTML`).
- Size/deps: `minidenticons.min.js` 864 bytes, no dependencies.
- Seed mapping (`minidenticons.js`): `simpleHash` = for each char `(hash ^ code) * -5`, start 5, then `>>> 2` (a 30-bit FNV-like hash). Pattern: 5x5 mirrored, cell i painted if bit `i % 15` is set (15 bits). Colour: hue = `(hash % 9) * 40`, fixed saturation 95% and lightness 45%. About 15 + log2(9) ~ 18.2 bits. The hue depends on the same bits as the pattern, so the two are correlated. A custom `hashFn` can be passed.
- Offline: yes.
- Maintenance: 4.2.1, March 2024.
- Verdict: perfect size and licence, but only ~18 bits and a weak hash; fine as a model of "tiny SVG rects with viewBox", not for anything identity-related.

### Ethereum blockies

- Links: original https://github.com/download13/blockies (Erin Dachtler); Ethereum fork https://github.com/ethereum/blockies (archived; npm `ethereum-blockies` 0.1.1).
- Licence: README of both repositories says WTFPL; the fork's `package.json` says MIT. Ambiguous but permissive either way.
- Output: canvas only (`createIcon` returns `<canvas>`).
- Size/deps: `blockies.min.js` 1,371 bytes; the optional `hqx.js` upscaler is 452 KB.
- Seed mapping (`blockies.js`): the seed string is folded into four 32-bit words with Java's `hashCode` step (`w = (w << 5) - w + charCode`, char i into word i mod 4), then xorshift128 generates floats. Three colours: hue 0-360, saturation 40-100%, lightness = bell curve around 50% (sum of four randoms x 25). Then an 8x8 grid, left 4 columns random and mirrored; each cell = `floor(rand * 2.3)`: background 43%, foreground 43%, "spot" colour 13% ("spots create structures that look like eyes, mouths and noses"). 32 cells x ~1.43 bits ~ 46 bits of pattern + colours, from a 128-bit state.
- Offline: yes.
- Maintenance: ethereum/blockies archived (last push 2022); download13 last push 2020.
- Verdict: good idea (three-state cells, mirror for pareidolia, bell-curve lightness), but canvas-only and the seed folding is weak; reimplement over SHA-256 bytes and render to SVG.

### Jazzicon (MetaMask)

- Link: https://github.com/MetaMask/jazzicon ; npm `@metamask/jazzicon` 2.0.0.
- Licence: ISC ("Copyright (c) 2020 MetaMask").
- Output: a `<div>` (round, coloured background) containing an `<svg>` with three rotated, translated full-size `<rect>`s.
- Deps: `color`, `mersenne-twister` (runtime).
- Seed mapping: a JavaScript number seeds MT19937 (MetaMask passes `parseInt(address.slice(2, 10), 16)`, i.e. 32 bits). Palette of 10 fixed colours, hue-shifted together by -15..+15 degrees; background + 3 shapes take 4 distinct colours; each shape gets an angle, a distance from centre and a rotation. At most 2^32 pictures.
- CSP: `paper.js` sets `container.style.*` through CSSOM. CSSOM assignments are generally not blocked by `style-src` (only `style` attributes in markup / `setAttribute('style')` and `<style>` are), but the project rule is "no inline styles", so it would need a patch anyway.
- Maintenance: package republished 2026; algorithm unchanged since 2016-ish.
- Verdict: no (deps, 32-bit seed, inline styles). The "rotated overlapping squares" look is easy to recreate with our own palette if wanted.

### hashicon (Emerald)

- Link: https://github.com/emeraldpay/hashicon (formerly ETCDEVTeam/hashicon); npm `@emeraldpay/hashicon` 0.5.2 (2022). The unscoped npm `hashicon` 0.3.0 is the older version.
- Licence: Apache-2.0.
- Output: canvas (HiDPI aware). React wrapper available.
- Deps: `@stablelib/blake2s`; `js-sha3` for the legacy Keccak mode.
- Seed mapping (`index.ts`, `renderer.ts`): default hasher is BLAKE2s with a 16-byte digest keyed with "emerald/hashicon"; the digest is read as 8 uint16 values: [0] hue, [1] saturation (70-100), [2] lightness (45-65), [3] secondary hue shift (60-300 degrees), [4] figure alpha, [5] figure index (1 of 254 hand-made figures over 28 triangles of a hexagon), [6] per-triangle hue variation. Fake lighting on three faces makes it look like an isometric cube.
- Verdict: not usable (canvas, deps, Apache-2.0 NOTICE handling), but "hue + complementary shift + light/dark faces" is a good colour scheme to copy as an idea.

### Gravatar defaults: identicon, monsterid, wavatar, retro, robohash

- Links: https://docs.gravatar.com/sdk/images/ ; history: https://blog.gravatar.com/2008/04/22/identicons-monsterids-and-wavatars-oh-my/
- What they are: server-rendered PNG defaults (`d=identicon|monsterid|wavatar|retro|robohash`), keyed by a SHA-256 hash of the e-mail address (the docs now say SHA-256; MD5 historically). The 2008 post says Gravatar "internalized" the ideas of the WP_Identicon and WP-MonsterID plugins (Scott Sherrill-Mix) and the Wavatars plugin (Shamus Young). The robohash option is RoboHash's art (below). Origin of "retro": unknown.
- Licence of Gravatar's implementation and images: not stated (closed service). Docs are CC BY-SA 4.0.
- Offline: no; requires sending a hash to Gravatar.
- Verdict: unusable for Freesia (network, privacy).

### RoboHash

- Link: https://github.com/e1ven/Robohash ; site robohash.org.
- Licence: code MIT/Expat. Art per set (README table): set1 robots by Zikri Kader, CC-BY-3.0 / CC-BY-4.0; set2 monsters by Hrvoje Novakovic, CC-BY-3.0; set3 robot heads by Julian Peter Arias, CC-BY-3.0; set4 cats by David Revoy, CC-BY-4.0; set5 humans by Pablo Stanley (avataaars), "Free for personal and commercial use"; set6 cosmic apes by OceanSlim, CC0.
- Output: PNG/JPEG composed from PNG layers with Pillow, Python server or library.
- Seed mapping (`robohash.py`): SHA-512 hex digest split into 11 equal blocks -> integers; block 1 picks the set, block 0 the colour (set1), 2-3 the background; then each part directory takes the next block mod number of files. README claims "hundreds of millions of variations".
- Offline in browser: no (Python, large PNG sets). There is a third-party SVG/JS port (elvis-wolcott/robohash) whose licence was not checked.
- Maintenance: "mostly feature-complete and in maintenance mode" (README).
- Verdict: no; server-side and the art belongs to several artists.

### MonsterID

- Link: https://github.com/splitbrain/monsterID (dump of the 2007 original); successor https://github.com/sandfoxme/monsterid (not checked).
- Licence: code and graphics MIT ("All graphics were created by Andreas Gohr ... provided under the MIT License").
- Output: PNG via PHP GD, composed from PNG part images.
- Seed mapping (`monsterid.php`): `srand(hexdec(substr(md5(seed), 0, 6)))`, i.e. only 24 bits; then PHP `rand()` picks legs 1-5, hair 1-5, arms 1-5, body 1-15, eyes 1-15, mouth 1-10 (281,250 combinations, ~18.1 bits) and a random RGB body colour in 20..235. At most 2^24 distinct pictures.
- Verdict: no (PHP/PNG). Historically important as the first "part-based creature" generator; inspired by Don Park and "Combinatoric Critters".

### Wavatars

- Links: https://www.shamusyoung.com/twentysidedtale/?p=1462 (plugin), development notes https://www.shamusyoung.com/twentysidedtale/?p=1461, deprecation https://www.shamusyoung.com/twentysidedtale/?p=1618
- Licence: the author answered "It's all GPL'd" in the comments; GPL version not confirmed (Elgg port is GPLv2).
- Output: PNG via PHP GD, part images coloured at runtime.
- Seed mapping: per the author, 956,384 shapes x 57,600 colour combinations (~35.7 bits nominal). Exact hash use not checked.
- Verdict: no (GPL, PHP, deprecated since Gravatar absorbed it).

## Character and people styles

### DiceBear

- Links: https://github.com/dicebear/dicebear (code), https://github.com/dicebear/styles (style definitions), https://www.dicebear.com/licenses/
- Licence: code MIT ("Copyright (c) 2026 Florian Körner"), covering libraries, CLI and website, not the styles. Each style has its own licence, repeated in the `meta.license` block of its JSON file.
- Version: `@dicebear/core` 11.2.0 (2026-12), no dependencies; 69 styles in `@dicebear/styles` (JSON definitions, 10.5 MB for all). The 9.x per-style npm packages (`@dicebear/avataaars` etc., 9.4.3) still exist.
- Output: SVG string or data URI (`avatar.toString()`, `toDataUri()`). Style JSON uses SVG presentation attributes (`fill`, `transform`); the four CC0 styles checked (identicon, pixel-art, thumbs, shapes) contain no `style=` and no `<style>`. Core output for other styles not checked.
- Seed mapping (`src/js/core/src/Prng.ts`): every decision has a key; value = `Mulberry32(FNV1a32(seed + ':' + key)).nextFloat()`. So every attribute gets its own independent 32-bit stream, independent of call order. `pick` sorts candidates by code point before indexing (stable across versions and languages). The number of distinct avatars is the product of variant counts. Examples computed from the JSON: identicon = 7 row variants on 5 rows x 19 colours ~ 2^18.3; pixel-art = clothes 22 x hair 45 x eyes 12 x mouth 23 x skin 8 x clothing colour 12 x hair colour 11 x eye colour 6 x mouth colour 4 ~ 2^32.7 nominal, plus optional accessories, beard, glasses, hat; thumbs = eyes 8 x mouth 5 x a few colours; shapes = 3 shapes of 7 variants x 5 colours each.
- Offline: yes with the library and a bundled style JSON. Also offers a public HTTP API (api.dicebear.com): must not be used (network).
- Maintenance: very active (v10 May 2026, v11 Nov 2026).
- Verdict: the most complete option. Using it means vendoring ES modules (TypeScript sources compiled to `lib/`) plus one CC0 style JSON. Legally fine for CC0 styles; but even CC0 styles are recognisably someone's art (DiceBear's own or a named artist's), which conflicts with "do not copy someone's distinctive art". Best used as a reference for the part-based data model and the per-key PRNG.

Licences of every DiceBear style (from https://www.dicebear.com/licenses/ and `dicebear/styles/LICENSE.md`):

| Style | Artist / source | Licence |
|---|---|---|
| adventurer, adventurer-neutral | Lisa Wischofsky | CC BY 4.0 |
| avataaars, avataaars-neutral | Pablo Stanley | Artist's own terms: "Free for personal and commercial use" |
| big-ears, big-ears-neutral | The Visual Team ("Face Generator") | CC BY 4.0 |
| big-smile | Ashley Seo ("Custom Avatar") | CC BY 4.0 |
| bottts, bottts-neutral | Pablo Stanley | Artist's own terms: "Free for personal and commercial use" |
| croodles, croodles-neutral | vijay verma | CC BY 4.0 |
| dylan | Natalia Spivak | CC BY 4.0 |
| fun-emoji | Davis Uche | CC BY 4.0 |
| glyphs | Matt Houser | CC BY 4.0 |
| icons | The Bootstrap Authors (Bootstrap Icons) | MIT |
| lorelei, lorelei-neutral | Lisa Wischofsky | CC0 1.0 |
| micah | Micah Lanier ("Avatar Illustration System") | CC BY 4.0 |
| miniavs | Webpixels | CC BY 4.0 |
| notionists, notionists-neutral | Zoish | CC0 1.0 |
| open-peeps | Pablo Stanley | CC0 1.0 |
| personas | Draftbit | CC BY 4.0 (npm 9.x package: "MIT AND CC-BY-4.0") |
| toon-head | Johan Melin | CC BY 4.0 |
| identicon, initials, pixel-art, pixel-art-neutral, shapes, thumbs, rings, and the other DiceBear-made styles (bears, blobs, cameo, cats, clay, constellation, critters, cutouts, disco, dogs, gaze, gaze-3d, glass, initial-face, jonna, jonna-kids, landscape, line-face, loops, marbles, moods, patchwork, pixelbot, planets, shadows, shape-face, shape-grid, skyline, slice, sprouts, squircles, stack, stripes, triangles, voxel-art, voxel-bot, waves, weave) | DiceBear | CC0 1.0 |

Totals per DiceBear: 50 CC0, 14 CC BY 4.0, 1 MIT, 4 artist's own terms (69 styles).
CC BY 4.0 needs visible attribution; "artist's own terms" are not a standard
licence and are vague about redistribution inside software.

### Multiavatar

- Link: https://github.com/multiavatar/Multiavatar ; npm `@multiavatar/multiavatar` 1.0.7 (2022).
- Licence: custom "MULTIAVATAR LICENSE v1.0" covering code and designs. Allows commercial use and modification, but forbids "to replicate a similar or competing product/service, using the design assets", forbids re-packaging or re-branding the avatar set, and requires Multiavatar to be "an addition to your product". The algorithm may be reused "with your own avatar designs". Not an OSI licence; not cleanly MIT-compatible.
- Output: SVG string. Single file, 68 KB minified, SHA-256 (CryptoJS) built in.
- Seed mapping: SHA-256 hex -> drop all letters -> first 12 decimal digits -> 6 pairs (00-99) -> each `round(0.47 * n)` to 0..47 -> picks env, clothes, head, mouth, eyes, top from 16 characters x 3 colour themes. 48^6 = 12,230,590,464 nominal (~33.5 bits); the README admits some parts look alike. The digit filter and the 0.47 rounding give a non-uniform distribution.
- Verdict: no (licence; distinctive art).

### Boring Avatars

- Link: https://github.com/boringdesigners/boring-avatars ; npm `boring-avatars` 2.0.4 (2025).
- Licence: MIT. Art is purely geometric and colours come from a palette the caller passes.
- Output: SVG via React components (variants: marble, beam, pixel, sunset, ring, bauhaus). React >= 18 is a peer dependency. Uses `<mask>` with `useId()`.
- Seed mapping (`utilities.ts`): Java `hashCode`, `Math.abs`, so 31 bits. Features come from `number % range` and from individual decimal digits of the same number (`getDigit`), so features are correlated; colours = `colors[(n + k) % 5]`. "beam" is a face: a rotated rounded square with two eyes and a mouth (open or closed), face colour = black or white by YIQ contrast against the wrapper colour.
- Verdict: not usable as a library (React), but the "beam" face is a good minimal geometric face; reimplementing a similar idea with our own shapes and better bit handling is easy.

### Other people/face generators from a seed

- Unicornify / go-unicornify (Benjamin Dumke-von der Ehe), https://github.com/balpha/go-unicornify — MIT; Go server producing PNG unicorns from an e-mail hash. Was the "unicorn" condition in Tan et al. (CHI'17), where it performed worst (see below).
- Notion Avatar (Mayandev/notion-avatar) — code MIT, assets CC0 per README; an avatar maker app (random + manual), not a seeded library. Art is "Noto avatar" style, distinctive.
- Avvvatars (nusu/avvvatars) — MIT; React only; letters or simple shapes on a colour.
- Open Peeps (Pablo Stanley) — CC0 hand-drawn people library; available seeded through DiceBear `open-peeps`.
- Bean Heads, formerly Big Heads (RobertBroersma/beanheads), https://github.com/RobertBroersma/beanheads — code and icons MIT (the author asks not to re-sell the icons); a React component with 17 enumerated props (hair 9, eyes 9, clothing 6, hat 7, skin tone 6, …); the README shows no seed, so a key would have to be mapped to the props by our own code. Recognisably one artist's style.
- React Nice Avatar (dapi-labs/react-nice-avatar), https://github.com/dapi-labs/react-nice-avatar — MIT, React only; `genConfig("any string")` makes a deterministic avatar from a string, the closest of the people libraries to what Freesia needs. Art by Micah from the Figma "Avatar Illustration System"; the licence of the art is not stated in the README, so it fails the "our own art" condition like DiceBear's `micah`.
- Urbit sigils (urbit/sigil-js), https://github.com/urbit/sigil-js — code MIT, artwork licence not stated. Not people, but the closest design to "a picture per key": Urbit IDs are built from 256-syllable alphabets, each of the 512 syllables has its own hand-drawn tile, and a four-syllable name fills a 2x2 grid, so there are as many sigils as IDs (about 4.2 billion, 2^32). The README shows only a React example. Worth knowing as a pattern (one designed glyph per byte, see Urbit's post "Creating Sigils"), not as code to take: 512 tiles are a large drawing job, and four tiles of a 256-bit key would show only 32 bits of it.

## Research on visual fingerprints and hash visualisation

### Perrig and Song, "Hash Visualization: a New Technique to improve Real-World Security" (1999)

- Link: https://netsec.ethz.ch/publications/papers/validation.pdf (also https://users.ece.cmu.edu/~adrian/projects/validation/)
- Defines a hash visualisation algorithm and desired properties: near-preimage resistance, near-2nd-preimage resistance and near-collision resistance, where "near" means perceptually indistinguishable; and a "regularity" property: images should contain recognisable shapes, because people are good at geometric objects. Suggested tests of regularity: compression ratio, or the frequency spectrum (non-regular images have wide spectra).
- Random Art: the input bits seed a PRNG; the PRNG chooses rules of a probabilistic context-free grammar that builds an expression tree F: [-1,1]^2 -> [-1,1]^3 (RGB per pixel). Example grammar: E ::= (C, C, C); C ::= A (1/4) | add(C, C) (3/8) | mult(C, C) (3/8); A ::= constant | x | y. All functions are scaled to map [-1,1] into [-1,1]. The real grammar also has sin, cos, exp, sqrt, division and mix; images in the paper use depth 12. Applications: root-key validation and Déjà Vu-style recognition-based authentication.
- No bit-capacity numbers. The paper notes that "near" depends on the person and leaves a similarity metric as future work.

### OpenSSH randomart ("drunken bishop")

- Link: Loss, Limmer, von Gernler, "The drunken bishop: An analysis of the OpenSSH fingerprint visualization algorithm" (2009), http://dirk-loss.de/sshvis/drunken_bishop.pdf
- Algorithm: field 17 x 9 = 153 cells; start at the centre [8,4]; the 128-bit MD5 fingerprint is read byte by byte, each byte from least significant bit pair, giving 64 moves; each 2-bit pair moves diagonally (00 up-left, 01 up-right, 10 down-left, 11 down-right); at a wall the bishop slides along it. Each cell counts visits and shows ` .o+=*BOX@%&#/^` for 0..14; `S` and `E` mark start and end. (Modern OpenSSH feeds the SHA-256 fingerprint.)
- Findings: random search over several million candidate fingerprints found no picture that was not "easily distinguishable" from the target under their metrics; but exact collisions are easy to construct by reversing loops of the walk (a loop drawn clockwise or anticlockwise gives the same picture), and the authors could not count all collisions for 128-bit inputs.

### Vash

- Link: https://github.com/thevash/vash (Java, AGPL-3.0, 2011). An open implementation in the Random Art family: a seeded tree of operation nodes renders abstract art.
- In the CHI'17 study, Vash was estimated at about 5,438 bits of output space and performed well when both pictures were visible (12% missed attacks) but worse when users had to switch between screens (27%).

### Tan et al., "Can Unicorns Help Users Compare Crypto Key Fingerprints?" (CHI 2017)

- Links: https://joshktan.com/papers/chi17.pdf , https://dl.acm.org/doi/10.1145/3025453.3025733
- Setup: 661 participants (MTurk), between-subjects, 17 conditions. Eight representations: hex (upper/lower), alternating vowel/consonant, numbers, words, sentences (all ~160 bits), and graphical: OpenSSH visual host key (<= 128 bits), Vash (~5,438 bits), unicorns (~2,854 bits). Attacks were simulated look-alikes that would cost 2^40, 2^60 or 2^80 brute-force attempts; for pictures the attacker matched "big picture" elements (overall pattern and colour; for unicorns background hue, horn length etc.).
- Missed attacks at 2^60, both visible, compare-and-confirm: sentences 6%, SSH randomart 10%, Vash 12%, words 14%, alternating 17%, hex 21%, numbers 35%, unicorns 54%. Unicorns at 2^40: 67% missed. Hex with compare-and-select (pick the matching one of three): 72% missed, the worst. Switching between screens: hex 30%, Vash 27%.
- Median comparison time: unicorns 2.0 s, Vash 2.2 s, SSH 5.5 s, hex 8.0 s, alternating 8.7 s. Graphical forms are fast but users compare only the overall look.
- Conclusions relevant to us: the number of pictures a person can tell apart "can only be determined empirically"; avatar-like pictures with many small attributes (unicorns) are the worst, because an attacker can match the big features and vary the small ones; unless users get help to compare details, "graphical representations appear not to be well suited for high-risk situations", but may suit low-risk uses where usability matters.

### Azimpourkivi, Topkara, Carbunar, "Human Distinguishable Visual Key Fingerprints" (USENIX Security 2020)

- Link: https://www.usenix.org/conference/usenixsecurity20/presentation/azimpourkivi
- They trained a GAN-based generator (CEAL) to make landscape images that people can tell apart even when inputs differ in one bit. Claims it "can reliably encode 123 bits of entropy"; 931 participants labelled 3,996 image pairs; the generator is 67 MB and takes about 2.3 s per image. This is a measure of how much effort it takes to make a picture carry ~120 human-distinguishable bits; hand-written avatar generators are far below that.

### Telegram

- Secret chats (https://core.telegram.org/api/end-to-end): the key visualisation uses the first 128 bits of SHA-1(initial key) followed by the first 160 bits of SHA-256(key used when the chat was upgraded to layer 46), 288 bits total, shown as a picture in the chat info (the docs fetched do not describe the drawing). This visualisation is separate from the 64-bit key fingerprint used only as a sanity check.
- Calls (https://core.telegram.org/api/end-to-end/voice-calls): SHA-256(key || g_a), split into four 64-bit integers, each mod 333 picks an emoji; four emoji ~ 33.5 bits. This is enough only because the key exchange uses a hash commitment (A sends hash(g_a) before seeing g_b), so a man in the middle gets a single guess instead of brute force.

### Signal safety numbers

- Source: libsignal `rust/protocol/src/fingerprint.rs` (AGPL-3.0); Signal blog https://signal.org/blog/safety-number-updates/
- Each side: SHA-512 iterated (5200 iterations in Signal's clients) over version, public identity key and stable identifier; 30 bytes are encoded as six 5-byte chunks, each `mod 100000`, giving 30 digits (~99.7 bits). The safety number is both halves, 60 digits, shown in 12 groups of 5, plus a QR code that compares automatically. Third-party analyses put the brute-force cost at about 112 bits once the 5200 iterations are counted (not verified here).

### What the research says about bits and distinguishability

- Pictures are fast to compare (2 s versus 8 s for hex) but people look at the overall shape and colour. An attacker who can grind keys only needs to match those big features.
- Nobody publishes a reliable "bits per picture" number for hand-made generators. The nominal output space (18 bits for 5x5 identicons, 2^33 for DiceBear pixel-art, 12e9 for Multiavatar, thousands of bits for Vash) says nothing about how many a person can tell apart. Only a dedicated trained generator reached a measured ~123 bits.
- Without a commitment scheme, a decorative avatar should not be presented as verification. Telegram gets away with ~33 bits only thanks to the commitment; Signal uses ~200 bits of digits plus QR.
- For Freesia: treat the avatar as a recognition aid ("this is the chat I think it is"), not as key verification. Since the seed is a hash of the chat key, anyone who can choose keys could grind for a look-alike avatar, at a cost of roughly 2^(distinguishable bits).

## Algorithms worth reimplementing

All five below can be written in plain JavaScript with `crypto.subtle.digest`
and `document.createElementNS('http://www.w3.org/2000/svg', ...)` plus
`setAttribute` for presentation attributes (`fill`, `d`, `x`, `transform`),
which a strict CSP allows. No `style` attributes, no `<style>` element, no
`innerHTML` needed.

### 1. Seed and bit spreading (common to every style)

1. Input: `seed = SHA-256(utf8("freesia/avatar/v1") || chatKeyHash)`. The label separates this use from every other use of the chat key hash and lets us change the design later (`v2`) without old and new pictures colliding by accident. Both partners must feed exactly the same bytes; if the input ever comes from two public keys, sort them first so the order does not depend on who computes it.
2. Read features from the 32 bytes with a bit reader that never reuses bits: `take(n)` returns the next n bits. Spend bits in order of visual importance (layout first, then main colour, then details), so a change in the first bits changes the most visible features.
3. Choose 1 of k options with `floor(take(32) * k / 2^32)` (or `take(32) % k`): with 32 bits per choice the bias is below 2^-27 even for odd k. Avoid what the libraries do wrong:
   - minidenticons takes the hue from `hash % 9` of the same bits that draw the pattern (correlated);
   - Boring Avatars reads several features from decimal digits of one 31-bit number (correlated);
   - Multiavatar drops hex letters and rounds 0..99 into 0..47 (non-uniform);
   - Jazzicon and MonsterID seed a PRNG with only 32 or 24 bits.
4. If more bits are needed than 256, expand with HKDF or SHA-256(seed || counter); DiceBear's per-key approach (`hash(seed + ":" + key)`) is another option and keeps features independent of each other.
5. Freeze the mapping and add a test vector (seed bytes -> expected SVG string), as Freesia already does for the protocol, so both clients and future versions draw the same picture.

### 2. Mirrored pixel grid (GitHub, blockies, minidenticons)

- Grid N x N; only the left `ceil(N/2)` columns are random and mirrored to the right. Vertical-axis symmetry makes people see faces and creatures (blockies README calls it pareidolia).
- Two states per cell: 5x5 -> 15 bits; 7x7 -> 28 bits; 8x8 -> 32 bits. Three states (background / foreground / accent with probabilities 43/43/13% as in blockies) give eye-like spots and ~1.43 bits per cell.
- Reject ugly outputs deterministically: if fewer than ~25% or more than ~75% of cells are filled, or the grid is not connected, take the next bits and redraw (deterministic, both sides do the same).
- Render as one `<path>` per colour with a run per cell (`M x y h1 v1 h-1 z`) inside `viewBox="0 0 N N"` with `shape-rendering="crispEdges"` and a small margin (minidenticons uses `viewBox="-1.5 -1.5 8 8"` for 5x5).
- Distinguishability at 32-40 px: good for about 15 pattern bits plus one of ~10 hues.

### 3. Tile quilt with rotational symmetry (Don Park 9-block, Jdenticon 4x4)

- Grid 3x3 (Don Park) or 4x4 (Jdenticon). Cells are grouped: centre, corners, sides. Each group draws one shape from a small table, rotated 0/90/180/270 degrees around the icon centre for each position in the group, which gives four-fold rotational symmetry.
- Per group spend: shape index (2-4 bits), base rotation (2 bits), invert (1 bit: swap shape and background inside the cell), colour slot (1 of 3-5). Don Park: 17 shape bits in total; Jdenticon: ~18.5.
- Shapes are polygons on a small vertex lattice (Don Park: indices 0..24 of a 5x5 lattice; e.g. triangle {0,4,20}, diamond {2,14,22,10}). We must draw our own table of ~16 shapes; that is all the "art" this style needs.
- Centre shapes must be symmetric (Don Park restricts the centre to 4 symmetric patches) so the result stays balanced.

### 4. Part-based character (MonsterID, RoboHash, Multiavatar, DiceBear, Boring "beam")

- A character is a stack of layers drawn in a fixed order: background, body/head silhouette, eyes, mouth, top (hair, ears, antennae), accessory. Each layer has K variants stored as SVG path data (`d` strings) in a JS table, with colour slots (`fill` = slot name resolved at draw time). Bits = sum of log2(K) over layers plus colour bits.
- Constraints as data: e.g. a hat variant hides the hair layer; some eyes only fit some head shapes. DiceBear models these as components with variants, weighted probabilities and per-key random choices; copy the data model, not the art.
- Prefer parametric features over hand-drawn parts so the art is ours and cheap to make: head = superellipse or rounded square with radius from bits; eyes = circles or arcs with spacing, size and pupil offset from bits; mouth = quadratic Bezier whose control point height (smile/frown) and width come from bits; optional cheeks, antenna, ears from a few bits each. Boring Avatars "beam" shows that a rotated rounded square + two eyes + one mouth line already reads as a face at 36 px.
- Keep features big. The CHI'17 unicorns had thousands of bits but users missed 54% of look-alike attacks because they compared only overall look. At avatar size, plan for maybe 5-7 clearly visible features with 3-16 variants each (roughly 15-25 distinguishable bits) and let the remaining bits drive nothing, rather than many tiny details.

### 5. Colour selection with good contrast

- Hue: quantise to 12-16 evenly spaced hues chosen from bits; people do not reliably tell apart finer steps at small size (GitHub and Jdenticon nominally use 12-28 hue bits, which is wasted precision). Prefer OKLCH (CSS `oklch()` works as a `fill` value in current browsers; else convert to sRGB hex in JS) so equal steps look equal; with HSL, correct lightness per hue as Jdenticon does (perceived mid-lightness table 0.55, 0.5, 0.5, 0.46, 0.6, 0.55, 0.55 per sixth of the hue circle; yellow needs to be darker, blue lighter).
- Saturation and lightness: fixed bands, not free bits. blockies keeps saturation 40-100% and lightness on a bell curve around 50%; hashicon 70-100% and 45-65%; minidenticons 95% / 45%.
- Second colour: complementary or split-complementary offset from the first hue (hashicon shifts by 60-300 degrees from bits), or a darker/lighter shade of the same hue (Jdenticon's theme: dark grey, mid colour, light grey, light colour, dark colour, never pairing dark grey with dark colour or light grey with light colour).
- Contrast check: compute WCAG relative luminance of both colours and require a contrast ratio of at least 3:1 between shape and background; if it fails, step the foreground lightness until it passes (deterministic). For facial features on a coloured head, pick black or white by luminance (Boring Avatars uses YIQ = (299R + 587G + 114B) / 1000 >= 128 -> black).
- Dark mode: either draw on a background colour that is part of the avatar (identical in both themes) or keep the background transparent and validate contrast against both theme backgrounds.
- Avoid hues that carry UI meaning in Freesia (for example an error red used for warnings), or restrict them to secondary slots.
