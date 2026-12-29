# Testing the PWA on an Android emulator

**Situation.** The author wants the PWA checked on Android without a phone, or a finding depends on Chrome for Android (sharing, push delivery, Back, password prompts). Set up on 2026-12-18 by a side session for PWA 125 (the author allowed Android Studio and the two SDK licences for that session only: ask again before installing or accepting anything else).

**What is installed on the author's Mac** (do not reinstall):

- Homebrew casks `android-studio` and `android-commandlinetools`; the SDK in `~/Library/Android/sdk` (emulator, platform-tools, `system-images;android-37.0;google_apis_playstore;arm64-v8a`).
- AVD `freesia_test` (Pixel 8, Android 17, Chrome 145, no Google account), with the stand's test CA as a user CA.

**Start and drive it:**

```sh
~/Library/Android/sdk/emulator/emulator -avd freesia_test -no-audio -no-boot-anim -gpu swangle -no-metrics
adb forward tcp:9333 localabstract:chrome_devtools_remote   # Chrome DevTools protocol for scripts
```

- `-gpu swangle` is needed on this Mac: the default draws magenta tiles, and `-feature -Vulkan` does not boot Android 17. Rendering is then in software, so frame times are not those of a phone.
- avdmanager from Homebrew's cmdline-tools fails with "Package path is not valid": copy cmdline-tools into `$SDK/cmdline-tools/latest`.
- A user CA: Settings → Security & privacy → More security & privacy → Encryption & credentials → Install a certificate → CA certificate.
- Taps: `uiautomator` sees the page's nodes with their labels. Typing: DevTools `Input.insertText` once the keyboard is up. Incognito tabs block screenshots (FLAG_SECURE); DevTools and uiautomator still work.
- Push: `adb shell dumpsys activity service com.google.android.gms/.gcm.GcmService` lists each push received, its priority and `[MSG_DELAYED]`: this tells a delay on the server from one on the device. `adb shell dumpsys deviceidle force-idle` puts the device into Doze.
- `adb emu virtualscene-image wall|table <png>` puts a picture (a QR code) into the virtual camera's scene.

**What Chrome for Android does that desktop Chrome does not:**

- Web Share accepts only an allowlist of MIME types (text/plain, image/*, video/*, audio/*, application/pdf…), checked against the file name's extension too. `application/octet-stream` fails with `NotAllowedError` ("Permission denied") while `canShare()` says true; .zip and .bin fail with any type. Safari on iOS shares any type, so the author's iPhone never showed it. Since PWA 127 `shareType()` in js/ui/media.js gives the type.
- A field with `type="password"` makes Chrome offer to save its value in Google Password Manager; `autocomplete="off"` does not stop it.
- A push sent without `Urgency: high` reaches Chrome only when the device leaves Doze (FCM sends it at normal priority). The server sends `Urgency: high` since 2026-12-18 (the draft recommends it). With it FCM hands the push to Chrome at once (`priority=HIGH`, no `[MSG_DELAYED]`), yet in deep Doze (`dumpsys deviceidle force-idle`) the notification still waits for the device to wake: Chrome runs the push in a JobScheduler job that waits with `WAIT:DEV_NOT_DOZING` (Chromium `ChromeGcmListenerServiceImpl` handles at once only subscriptions with a special flag, which web push ones seem to lack). Neither the server nor the PWA can change that; do not chase it again.
- The tooltip of a button (`title`, and oat's `tooltip.js` on `mouseover`) stayed on screen after a tap, until a scroll: Chrome sends a mouseover after a tap and focuses the button. Since PWA 127 oat's tooltip ignores both while the last pointer was a finger (vendor/oat/README.md).
- Before blaming HTTP: the emulator sessions used the stand over HTTPS, so none of these findings came from an insecure page. The author's real phone is an iPhone, so findings that only Chrome shows were never seen there.
- System Back runs the page's `popstate` path, not the Escape key's.
- Chrome ignores Android's font scale; only its own Default zoom changes text size.
- Notification permission is two prompts: Chrome's, then Android's POST_NOTIFICATIONS. Push still arrives after a force-stop.
- Without a Google account there is no WebAPK: "Install" makes a shortcut with a Chrome badge, and no icon badge.

**The camera prompt (PWA 145, 2026-12-19):**

- Chrome asks for the camera on the first `getUserMedia` (Allow while visiting / Allow this time / Never allow); the virtual back camera then shows a 3D room. A QR placed with `virtualscene-image wall` was not in view of the default pose, so scanning itself was not seen there.
- After "Never allow" Chrome refuses at once with `NotAllowedError` and asks nothing. CDP `Browser.resetPermissions` did not clear it. A fresh origin does: `adb reverse tcp:8095 tcp:8090` serves the same PWA from the Mac as `http://localhost:8095` (localhost is a secure context, no certificate needed), with no permission and no cache.
- Drive the page over DevTools from Node 22 (built-in `WebSocket`): open `ws://localhost:9333/devtools/page/<id>` (ids from `curl localhost:9333/json`) and send `Runtime.evaluate` with `awaitPromise: true, returnByValue: true`. Find a button's screen box with `uiautomator dump` (its `bounds`), tap with `adb shell input tap X Y`, see the screen with `adb exec-out screencap -p`.

- A throwaway server from `server/scripts/dev.sh` works too: `adb reverse tcp:<port> tcp:<port>` for its port, since the CSP allows `ws://127.0.0.1:*`. An account made by a script (`running.app.client.createAccount`) skips the interface: reload the page once and pass "Save your key", or Back from a chat leads to the first screen, as if signed out (2026-12-29).

**Not testable there:** a real slow link (`adb emu network speed` barely throttles), real jank, Doze timing of a real phone, scanning a QR through the camera by hand.

**Source.** Side session "Android: check PWA 125 on the emulator", 2026-12-18; report with screenshots in the session's notes (`android-emulator-pwa125-report.md`).
