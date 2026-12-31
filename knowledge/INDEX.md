# Knowledge index

One line per piece of knowledge: `- [Title](slug.md) — when to open it`.

## Working with the author

- [Ask questions as a numbered list](questions-as-numbered-list.md) — before asking the author anything: design choices, unclear requirements
- [The author's words go into the repository in English](quotes-in-english.md) — before quoting the author in knowledge, the plan or a commit message
- [README and public texts: writing style](readme-writing-style.md) — before writing or editing README.md or other public texts about Freesia
- [The author's e-mail in the draft is intentional](author-email-in-draft.md) — before removing personal data from the repository, or when editing the draft's author block or the landing's contact page
- [When the author wants a conversation, do not offer work](conversation-not-offers.md) — when the author asks open questions with no task, or after the work is done; before ending an answer with an offer to do something
- [The author keeps the protocol small](author-prefers-small-protocol.md) — before recommending a new command, member, rule or mechanism to the author, and when fixing a finding: prefer removing rules

## Repository

- [Signed commits and tags from Claude Code](signed-commits.md) — before committing, tagging or pushing; when GPG signing fails; before choosing between `main` and a branch
- [Checking a commit for private data before it goes public](privacy-review-before-push.md) — before pushing to the public repository, squashing a branch into `main`, or when the author asks for a privacy review
- [Copilot reviews every pull request](copilot-review-on-pull-requests.md) — right after opening a pull request, or when Copilot has commented on one
- [Putting pictures into a GitHub issue](github-issue-with-pictures.md) — when an issue or a comment on GitHub needs screenshots, or when a page opens a file dialog instead of having a file input
- [Reviewing the code before a merge: one fresh agent per component](code-review-by-component.md) — when the author asks whether the code is ready to merge or for a wide review; when looking for bugs that green suites miss; before changing what a message bubble is made of
- [A logo with a painted "transparent" checkerboard](painted-checkerboard-logo/README.md) — when an image looks transparent but is a JPEG, or before putting a new logo or picture into the README
- [Claude reviews pull requests on GitHub](claude-review-on-pull-requests.md) — after opening a pull request, when the review by Claude is missing or suspiciously quick, or before changing its model or workflow

## Protocol specification

- [Freesia's threat model and settled security decisions](threat-model.md) — before judging a risk, ranking review findings or proposing any security change: lists what the author has rejected
- [Rendering the Internet-Draft: kramdown-rfc and xml2rfc](internet-draft-toolchain.md) — before rendering spec/draft-buzanov-freesia.md, when kramdown-rfc or xml2rfc prints an error or warning, or before changing the look of the draft's web page (tools/spec-page)
- [Test vectors: how they are made and cross-checked](test-vectors-cross-check.md) — when the protocol changes or a test vector is in doubt
- [Outside reviews of the PWA's crypto.js: what is not a bug](crypto-module-findings.md) — when someone reports problems in clients/freesia-pwa/js/crypto.js (unkeyed fallback, tag reflection, nonce, key commitment), before changing it or the draft because of them
- [A record kept aside during a gap fill is processed even if deleted](gap-fill-kept-record.md) — before changing how a client fills a gap in a box or raises its cursor to `head`
- [Live messages: the author's idea, deferred](live-messages-idea.md) — when messages that are never stored, presence or "online" status come up, or before adding a command that relays without storing
- [Reviewing the protocol draft with fresh agents](spec-review-with-fresh-agents.md) — after changing the draft, before calling it ready for independent implementers

## Server

- [net/http writes its own error answers below any handler](go-net-http-own-error-texts.md) — when a probe of the server sees Go's texts ("400 Bad Request", "Client sent an HTTP request to an HTTPS server"), or before changing how the server listens or serves TLS
- [coder/websocket: a read deadline drops the connection](coder-websocket-read-deadline.md) — before adding a timeout around a WebSocket read or closing a connection in Go, or when a peer sees EOF or a reset instead of a close code; when downloads or long answers break on a slow link now and then, or before changing how the server pings
- [Bounding the memory of all connections together](server-memory-bound.md) — before changing how the server queues frames, reads long frames, answers `get` or counts subscriptions, or when clients are closed with 1013 or wait for seconds
- [Pausing the background servers without losing their data](pausing-dev-servers.md) — when the author asks to pause or stop background tasks while a dev server or stand runs
- [A throwaway PostgreSQL cluster on macOS](macos-postgres-dev-cluster.md) — when initdb or pg_ctl fails on macOS (locale, "multithreaded", socket path), or when writing a script that starts PostgreSQL
- [Docker commands hang on docker-credential-desktop](docker-credential-helper-hang.md) — when docker compose or docker pull hangs without output, or before checking server/compose.yaml
- [Making commit-versus-event races deterministic in server tests](deterministic-event-order-tests.md) — when a server test must reproduce an event that arrives after a commit or after an answer, a database outage or a lost COMMIT, or a race test is flaky
- [Reserve then Cancel does not give the token back](rate-limiter-wait-consumes-token.md) — before writing a "would this be limited" check with golang.org/x/time/rate, or when a server answers 429 / err limit to ordinary traffic
- [Go's encoding/json takes null for a string or a slice](go-json-null-is-silent.md) — before writing a Go reader that must refuse or skip values of the wrong type in JSON from outside
- [Running dev.sh in a container where you are root](dev-server-as-root.md) — when initdb refuses to run as root in a cloud session, or before running the integration or interop tests there
- [Finding dead Go code without network access](go-dead-code-offline.md) — before looking for unused code in the Go server or the console client, or when `deadcode` cannot be installed
- [Tests that pass without testing anything](vacuous-vector-tests.md) — when writing any new test, above all one that reads test-vectors.json or another fixture; when a test passes on deliberately broken code

## Clients

- [The client's version number](client-version-number.md) — when changing the update block or `VERSION` in sw.js
- [Changing sizes and gaps in the PWA: measure them in screenshots](measuring-gaps-in-screenshots.md) — when the author finds something in the PWA bulky or too far apart, before changing a size or a margin in app.css, or when a small button comes out 40 px high
- [Running and debugging the PWA in a browser](pwa-browser-testing.md) — before testing clients/freesia-pwa in a browser or against the console client; when the page shows old code, "Response served by service worker has redirections", CSP errors, "not supported", a visible "hidden" element, push notifications or dialogs look wrong, new icons are blank, the feed does not stay at its end, a screen change or an animation seems stuck or cannot be watched, or the server answers 429; before hiding a chat on a test account; when iOS offers AutoFill Contact in a field, when the composer or header misbehaves with the iOS keyboard or the feed slides back to its end while it is open, a video picked on iOS seems stuck or arrives re-encoded; before using the iOS Simulator tool or when it will not attach; before checking in Safari or Chrome on the Mac itself; before writing a swipe from pointer events, or to show a visual idea in the PWA without changing it
- [Closing a group that another one continues](continued-groups.md) — before changing how a client closes a recreated group or tells the user's other devices about it, or how the PWA sends a put again after a lost connection
- [The user's own group messages confirm no contact](own-tags-confirm-nobody.md) — before changing how a client checks authorship tags or decides whom to tag in a group
- [Hosting the PWA with Caddy](hosting-the-pwa-with-caddy.md) — before serving clients/freesia-pwa from Caddy or another static server, or when a hosted copy will not install, Safari refuses the page, or the manifest has the wrong type
- [Trying the PWA on a phone over the local network](pwa-on-phone-over-lan/README.md) — when the author wants to see the client on a phone, deploy or update the test stand (the PWA or the landing page), or a page on a LAN address says "Missing: OPFS"
- [A frozen PWA page: finding the loop](frozen-pwa-page.md) — when a click in the PWA leaves the browser pane timing out with the pane in view, or a screen re-renders itself from an event listener
- [Service worker caches belong to the origin](service-worker-caches-per-origin.md) — before changing install or activate in sw.js, or adding a service worker registration
- [Settled client UI decisions](settled-client-ui-decisions.md) — when the author asks for "desktop version"; before proposing a new prompt, permission request, onboarding step or shortcut list in a client, or changing client defaults such as notifications or automatic file downloads; before changing what a push notification says; before changing the sheet that chooses an emoji; before proposing an export of all chats; before deleting local data of a left group or hidden chat
- [A push for one's own message: `here` was never sent](push-own-message-here.md) — when a device gets a push for its own message or while the app is open, or before changing when the PWA sends `here`, or when the PWA test suite hangs after a change to push or the service worker
- [Text of others inside a line the program writes](hostile-text-in-output.md) — before changing what the console client prints, or joining names, titles or texts of others with other words in one line
- [Histories of deleted chats that an older client kept](histories-kept-by-older-clients.md) — when a client learns a new message type, or before remaking the archives of deleted chats in the PWA
- [ZIP files of history exports: writing and checking them](zip-history-exports.md) — before changing how a client writes or reads a history ZIP, or when one client cannot read the other's
- [Checking the PWA's own QR encoder and decoder](qr-codec-testing.md) — before changing js/qr/, or when a QR code does not scan; to check our codes against the browser's BarcodeDetector
- [Splitting a large PWA module without a bundler or a linter](split-es-module/README.md) — before splitting or merging modules in clients/freesia-pwa/js/ui, or when the page says a module "does not provide an export named"
- [Unread counts: what was wrong and how to reproduce it](unread-count-after-restart.md) — when the author says messages open as already read or a count is missing or wrong; before changing how a client counts unread messages or proposing to sync what was read between devices, or before explaining a report as intended behaviour
- [Testing that something did not happen, without a sleep](test-that-nothing-happened.md) — when a PWA test asserts that no request, download or event happened, or uses setTimeout before an assertion
- [How fast a full scan search is, and when an index would pay](client-search-speed.md) — before changing how a client searches messages, or when a search index (trigrams, full text) is proposed; before adding PWA code that reads a whole chat history (msgAll, msgEach)
- [Filling a chat with thousands of messages](bulk-messages/README.md) — when the author asks for many messages in a chat (a long feed, a load test) from a test account
- [Measuring smoothness from an iPhone screen recording](smoothness-from-screen-recording.md) — when the author sends a screen recording (.mp4) or asks whether scrolling or an animation is smooth
- [Holding one request in the PWA's fake server](pwa-fake-server-hold-request.md) — when a PWA core test must make two calls overlap, delay an answer, drop a connection mid-request, restart a client, kill it between two writes, take one client offline, force a race in one order, or send a file over 2 GB
- [Interrupting a command mid-transfer in a test](interrupting-a-background-process.md) — when a manual check must kill a client partway (a download, a sync) and see what it keeps, or `kill -INT` seems to do nothing
- [Avatars drawn from the chat key](avatars-from-chat-key.md) — before adding avatars or profile pictures to a client, or when the author asks about them
- [The light theme's cream: how the author tunes it](light-theme-palette.md) — when the author finds the light theme yellowish, too warm or cold, or asks for another background colour
- [A message in the feed jumps when pictures above it load (Safari)](feed-jumps-in-safari.md) — when the feed moves by itself on an iPhone but not in Chrome, or before changing how the feed keeps its scroll position
- [Audio files in the browser's own player: what plays where](audio-in-browsers.md) — before changing how the PWA shows audio files, or when a sound file has no player or shows as an empty video
- [Message text is shown as plain text](message-text-is-plain.md) — before making links, mentions or formatting in message text active in a client
- [A key that leaves a screen must not lose typed text](back-key-keeps-typed-text.md) — before adding Escape or another shortcut that goes back or closes a screen, or when a "field has text" check fires on checkboxes or prefilled fields
- [A dialog opened by a long press or a right click closes at the release](long-press-and-dialogs.md) — before opening a menu or dialog while a finger or a mouse button is down, handling `contextmenu`, or testing a long press or a right click
- [Emoji the device's font does not have](emoji-newer-than-the-font.md) — when emoji show as boxes, or before updating the PWA's list of emoji
- [Driving the PWA's page in the iOS Simulator from the shell](ios-simulator-page-scripts/README.md) — when a simulator check needs the core's state, a toast another one hid, the app offline without stopping the server, or a long key pasted; when a button in the simulator seems dead or `wi.py eval` prints `timeout`
- [Testing the PWA on an Android emulator](android-emulator-pwa-testing.md) — when the PWA must be checked on Android, a finding depends on Chrome for Android (share, push in Doze, Back, password prompts), or before starting the emulator
- [Wrapping the PWA for the desktop: two walls](desktop-client-stack.md) — before choosing a stack for the desktop client or putting the PWA into Tauri, Wails, Electron or a webview
- [The landing page: a static Next.js export with no React in the browser](static-next-landing.md) — before changing landing/ (its build, text, translations or what a page loads), when hreflang links or `npm run check` misbehave, or when a path with [brackets] fails in zsh
- [Settled decisions about the landing page](landing-settled-decisions.md) — before adding, removing or moving a button, a link or a page of the landing, or writing in a public text where the app is opened or the server is downloaded
- [Screenshots of the PWA and a console session for the landing page](landing-screenshots.md) — before replacing the landing's PWA screenshots or console transcript, or making demo chats with generated people
- [Tools for checking and translating the landing page](landing-tools/README.md) — before adding or rewording text in the landing's 19 languages, changing landing/scripts/check.mjs, checking the page on paper or at phone widths, measuring an animation tied to the scroll, or taking its picture with headless Chrome
