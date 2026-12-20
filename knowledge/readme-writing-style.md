# README and public texts: writing style

## Situation

Editing `README.md` or any other public text about Freesia: the philosophy, the "By design" section, the landing page.

## Solution

- The philosophy is a short manifesto in plain English: short, concrete sentences, simple words, no stock phrases.
- Avoid typical "AI" phrasing: no grand openings, no empty emphasis, no lists of adjectives.
- The project is called "Freesia" everywhere. "Freesia Messenger" appears only as the README title.
- The README philosophy has grown past one A4 page (about 840 words). The author accepted this, so do not trim it unasked.
- Claim no more than the README and the draft say. A fresh reviewer of the landing page (2026-12-19) found a short "the server sees" list (the draft's Privacy Considerations also list which boxes a connection uses, and push shows which chats share a device), "words that cannot be turned against you" (the README says only "proof": a contact can still quote you), "nothing a quantum computer breaks" for the whole system (HTTPS and push use public keys), and "an IETF Internet-Draft" (the README says "written as"). Take wordings from the README and check each claim there before publishing.

- The landing text of 2026-12-19 (commit 324760f: plain sentences, one fact each, a contrast with other messengers stated without naming them) is the model the author approved: «лэндинг теперь мне нравится и написан хорошо, продолжай в том же духе».
- Name a known idea by its usual technical term rather than describing it: the author replaced the card title "Servers stay apart" with "No federation".
- To show what sets Freesia apart, compare with other messengers in general words ("Some popular messengers…", "Most messengers…"), each claim true of well-known ones (Telegram's secret chats, photo compression, history kept only on the phone), and keep naming competitors to docs/related_projects.md (a choice made on 2026-12-19 without asking the author: a named claim goes stale as other apps change).

- Claims a fresh fact-check (2026-12-19) found overstated; don't bring them back:
  - "every chat comes back on a new device": not a chat deleted from the server (it stays only on devices that had it), not files freed with "Free space", not hidden chats or left groups.
  - "files arrive in the original": true for what the app gets, but the iPhone's photo library converts a video to H.264 before a web page gets it; say "pick the video in Files".
  - "invisible to scanners": a scanner still sees a web server (domain, certificate in CT logs, the owner's page or an empty one). Say "hidden from scanners… cannot tell that it is a Freesia server".
  - "freesia-cli was written from the draft alone": git history cannot show it (built beside the PWA, later commits follow the PWA). Say "shares no code with the web app and passes the same test vectors".
  - "any static host": it must serve HTTPS, on an origin of its own.
  - "No federation" text: say that every member connects to the chat's server directly, and that chats do not move to a new server.
- Push notifications: say that they are empty, so Apple and Google learn only when a message arrives for a device, not which chat or what it says (server/README.md, "Push notifications"). The author asked for this on 2026-12-19, after "Push notifications tell Apple and Google when a message arrives" read as if they knew more.
- "Contact the author": in every language the word for the author of a work, never "developer" or "creator", even where translators find "author" ambiguous; if needed, "Freesia's author". The author: «я бы указал именно с "автором" связаться, а не с разработчиком и не писателем».

- Claims the fact-check of the second rework (2026-12-20) found overstated; don't bring them back:
  - "files freed from the phone come back with a tap": only while the server still has them. The app frees only files the server still holds, but then that copy is the only one, and any participant of a direct chat can delete the chat on the server. Say "a tap downloads one again while it is still there".
  - "2 cryptographic algorithms": true of the protocol, not of the whole system (push signs with ES256, and there is TLS). Say "in the protocol".
  - "64 random bytes are a whole account": signing in also needs the server's address, which is published nowhere. Say "random bytes and a server's address".
  - "N lines of Go in the server": say that tests and libraries are not counted (there are nearly as many lines of tests).
  - "the key goes from your screen to their camera": it goes either way, or as text through a trusted channel.
  - "text is padded, so Hello looks the same as a full sentence": the whole message is padded, about 106 bytes of JSON around the text, so the record stays 297 bytes only for text up to 149 bytes (about 49 Chinese or Hindi characters). Say "has the same size as any short sentence".
  - "this page sets no cookies": true, but a reader counts `localStorage` as the same thing; say also that the browser remembers a language picked by hand.
  - "your own server" in a slogan reads as if every user had one. Say "a server you can run yourself".
- Claims the fact-check of the clients page (2026-12-20) found overstated; don't bring them back:
  - "every client is open source": "every" also covers clients that others write, which the same page invites. Say "every client here".
  - "add it to the home screen, and it opens offline and can notify you": the app opens offline after the first visit in any tab, a computer has no home screen, and only an iPhone needs the home screen for notifications (plan 5.5). Say that it opens offline, and separately "on a phone, add it to the home screen: on an iPhone, notifications work only after that".
  - A button's target can be a claim too: "Get the server" leads to the repository's releases, and on that day there was none. The author chose the target, so the text stayed; say so to the author when a link leads nowhere yet.
- Numbers and samples shown on the landing are copied from the draft, the test vectors and the code, and `npm run check` compares them (see [static-next-landing.md](static-next-landing.md)): take a new number from a source the check can read, not from memory.

## Rejected options

- For the landing (2026-12-20, chosen without asking the author): a table that compares Freesia with named messengers (the claims go stale), an FAQ and a "who is it for" block (much new text that repeats "Known limits"), a demo in JavaScript (the page runs no script of that kind), cards that fold away (they would hide the caveats), "0 public keys" as a number (push and HTTPS use them), "no third-party code" (the PWA vendors libsodium, Oat and Phosphor).

- **Earlier drafts** were rejected for AI-sounding phrasing. The author asked for a manifesto style, simpler words and a more thoughtful text.
- **Cutting the README back to one page:** the author chose to keep the longer text.

## Source

The approval and the federation title: the author, 2026-12-19, during the landing rework.

README work, early December 2026. The title "Freesia Messenger" was set by the author. The longer README was accepted on 2026-12-04, in the author's words (translated): "leave it as it is".
