# Testing that something did not happen, without a sleep

**Situation.** A PWA test must prove that the code did *not* do something: no `here` while the app is hidden, no download while automatic downloads are off. The tempting form is `await new Promise((r) => setTimeout(r, 50)); assert.equal(count, 0)`. On a slow machine the wrong call comes after the 50 ms, and the test passes on broken code.

**Essence.** The assertion needs a point in time after which the code can no longer act. Find the decision that the code makes and wait for that decision, not for the clock.

**Solution.** In `clients/freesia-pwa/test/`:

- **push.test.js.** `startPush()` wraps `client.here` to count the requests in `p.sent`. It also wraps `p._onOpen` to keep each connection's promise. `p.settled()` awaits those promises and `p.busy`, then one more microtask, because `_here()` hands the request on a microtask later. Then `assert.equal(p.sent.length, n)`.
- **autodownload.test.js.** Wait until the new file is in `Alice.auto.queue`, which means the event reached the automatic downloads. Then `await auto.idle()` and check that nothing ran.
- **To make two calls overlap**, as with a tap during a held download: wrap `db.msgGet` to set a flag once the second call has read its message. `download()` does not await between that read and its check of the running downloads.

**How to verify.** Break the code on purpose and run the test: it must fail. For example, remove `!this.visible` from `_here()` in js/push.js; "no here while hidden" then fails at once, where the 50 ms version could pass.

**Pitfalls.**

- A wrapper must be installed after the calls it should not count. The `msgGet` wrapper goes in after the automatic download has already read its message.
- A synthetic `keydown` Escape does not close a native `<dialog>`; only a trusted key does. Use the browser pane's key action to test dialogs, or the dialog stays open across screens.

**Source.** The review of the overnight code, 2026-12-13, commit "test(pwa): push tests wait for push.js to decide, not for 50 ms".
