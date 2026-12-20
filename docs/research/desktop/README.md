# A desktop client: options for its stack

`clients/freesia-desktop/` is planned and its stack is an open question (`freesia-plan.md`, section 10). This note collects what the choice depends on, so that it can be made in one sitting. Nothing here is decided.

## What any desktop client must keep

From the plan and the author's settled decisions:

- **No app stores.** No store can remove the client or ship its update. A desktop build is downloaded from the project's own release page, or the PWA is installed from its own origin.
- **No coordinator, no logic on the server.** The desktop client is a full client like the PWA and the console client: its own local copy of every chat, its own state rules from the draft.
- **One-failure rule.** The device keeps a full local copy of the history (draft, plan 5.3).
- **Push carries nothing.** A notification says only that there is something new.
- **Small and auditable.** The PWA uses no third-party code except libsodium, Oat and Phosphor; the console client depends only on `coder/websocket` and `golang.org/x`.

## What the two existing clients already give

| Client | What it is | What a desktop client could take from it |
|---|---|---|
| `clients/freesia-pwa/` | Plain JavaScript, no build step. Needs, and checks at start (`js/ui/main.js`): WebAssembly (libsodium), WebSocket, IndexedDB, `crypto.getRandomValues`, OPFS (`navigator.storage.getDirectory`; `js/opfs.js` adds `Worker`, and the files are written with `createSyncAccessHandle` in a dedicated worker, `js/opfs-worker.js`, which is used but not checked), Service Worker, CSS `light-dark()`. Uses where present: Web Push and notifications, `navigator.setAppBadge`, `navigator.share`, `visualViewport`, view transitions | The whole interface, the desktop behaviour added on 2026-12-13 (paste and drop of files, keyboard focus, arrow keys in lists, Escape, unread count in the title and badge, date tooltips, right-click menus) |
| `clients/freesia-cli/` | Go; a full client: `internal/engine` (state rules, sync, files), `proto`, `wire`, `fcrypto`, `ijson`, cross-checked with the PWA by the test vectors and `tools/interop/` | The protocol core, as a library for a native or webview interface |

The PWA's start check is the first wall for any webview wrapper: **without a Service Worker it refuses to start**, and without OPFS it cannot keep files.

## The options

Facts checked on 2026-12-13; each has its link in "Sources" below. "Not verified" means no primary source was found that night.

| Option | New code | What works | What stands in the way |
|---|---|---|---|
| **A. The PWA, installed from its own origin** | None | Chrome and Edge install it on Windows, macOS and Linux [1]; Safari 17 on macOS 14 adds it to the Dock with Web Push, badges and service workers [2]; Firefox 143+ on Windows [3]. Updates are the PWA's own (`sw.js`). No signing, no installer | Firefox has no web apps on macOS, and they are off by default on Linux [3]; Chrome shows no badge on Linux [4]; starting at login is a switch the user turns on in `about://apps` (Chrome/Edge 91+), not something the app can ask for [5]; push with every browser window closed depends on the browser running in the background (not verified) |
| **B. The PWA's code in a system webview: Tauri 2 or Wails 3** | A wrapper, then changes to the PWA's storage and start check | Tauri 2.13 (2026-12-12) [6], Wails 3.1 (2026-11-01) [7]; small downloads (Tauri: under 600 KB for a minimal app [8]); Tauri's updater needs no server, only a static file, and always checks a signature [9] | Service workers do not work on Tauri's `tauri://` scheme on macOS (a localhost plugin is the workaround) [10], and the PWA refuses to start without one; **WebKitGTK on Linux has no `navigator.storage` at all**, so no OPFS (WebKitGTK 2.52.6, 2026-10) [11]; Web Push in a webview: an open feature request, no official plugin [12]; OPFS in WebView2 (Windows) not verified; one report of `createSyncAccessHandle` working in WKWebView [13] |
| **C. The PWA's code in Electron** | A wrapper | Ships its own Chromium (Electron 45.7, Chromium 156, 2026-12-09) [14], so OPFS and service workers behave as in Chrome | the bare runtime alone is a 121 to 159 MB zip per platform [14]; the built-in updater needs a signed app on macOS and has no Linux support [15] (electron-builder's updater covers Linux [16]); Web Push in Electron not verified; a large third-party runtime against "small and auditable" |
| **D. A native Go interface over the console client's engine** | A whole interface | Reuses `internal/engine`, already cross-checked with the PWA; one binary, no browser | Fyne 2.8 has **no right-to-left text** (open since 2019) [17], and the PWA has Arabic and Urdu; Gio 0.10 has bidirectional text and colour emoji [18], input methods on Linux only since 0.10.3 (2026-09) [19], notifications not on Windows [20]; every screen of the PWA written again |
| **E. Wails with the Go engine and the PWA's interface** | A bridge from the PWA's interface to the Go engine | Storage and sync move to Go (no OPFS needed), the interface stays HTML; Wails 3 has tray, notifications and an updater [7] | The PWA's interface calls the JavaScript core directly (`client.js`); a bridge means two implementations of the facade to keep in step; same webview limits as B for anything left in the page |

Every downloadable app (B to E) meets the systems' gatekeepers, which are not stores but cost money or a warning:

- **macOS.** Notarization needs a paid Apple Developer account [21]. Without it, since macOS 15 a control-click no longer opens the app: the user opens it once, then allows it in System Settings → Privacy & Security → "Open Anyway" [22][23]. Apple Silicon runs only signed code, at least ad hoc (the linker adds that signature itself; secondary source [24]).
- **Windows.** An unsigned or self-signed program shows "Windows protected your PC" until the user picks "Run anyway"; signed programs also warn until they build a reputation; Smart App Control on Windows 11 blocks unsigned files with no reputation; Microsoft's Artifact Signing starts at $9.99 a month [25].

## What this suggests

Hypotheses for the author's decision, not decisions:

1. **Option A is what a computer has until the separate client comes.** The author decided on 2026-12-12 that the desktop client is a client of its own, made later, and that the PWA keeps its single column. Option A needs nothing new, keeps every settled rule (no store, no signing, the same update path), and the night of 2026-12-13 went into it: paste and drop, keyboard, unread count, date tooltips, right-click menus. Its gaps are the browsers' (Firefox on macOS and Linux, badges on Linux); a hint on how to install it on a computer, like the one for iOS, would be a new onboarding step and is the author's call.
2. **If a separate app is wanted, B and C hit the PWA's two hard requirements**, a service worker and OPFS: on Linux WebKitGTK has no OPFS, and on macOS Tauri's scheme has no service worker. Making the PWA run without them is a change to its storage layer and its start check.
3. **E, or D with Gio, is the path that reuses the most tested code** (the Go engine), at the price of a new interface (D) or a bridge (E). Fyne is out while the client supports right-to-left languages.

## Sources

1. Chrome and Edge install PWAs on all three systems: see [5].
2. WebKit, "WebKit Features in Safari 17.0": https://webkit.org/blog/14445/webkit-features-in-safari-17-0/ ; the Dock badge needs notification permission granted in the web app: https://support.apple.com/en-us/104996 (MDN says desktop Safari lacks the Badging API; WebKit's own post is taken over it)
3. Firefox "taskbar tabs" (web apps): https://source.firefox.dev/docs/browser/components/taskbartabs/docs/index.html
4. MDN, badges on the app icon: https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/How_to/Display_badge_on_app_icon
5. Chrome, run on login: https://developer.chrome.com/blog/run-on-login
6. Tauri releases: https://v2.tauri.app/release/
7. Wails v3.0.0: https://github.com/wailsapp/wails/releases/tag/v3.0.0
8. Tauri, getting started: https://v2.tauri.app/start/
9. Tauri updater plugin ("This cannot be disabled"): https://v2.tauri.app/plugin/updater/
10. wry issue 389, service workers on the custom scheme: https://github.com/tauri-apps/wry/issues/389
11. A probe of WebKitGTK 2.52.6 under Tauri, `navigator.storage` missing: https://github.com/OxyHQ/Noted/pull/172 ; the same finding elsewhere: https://github.com/Danacus/sapling/pull/8
12. Tauri feature request "Push Notifications": https://github.com/tauri-apps/tauri/issues/11651
13. `createSyncAccessHandle` in WKWebView on macOS: https://github.com/dialog-db/dialog-db/pull/619
14. Electron releases: https://releases.electronjs.org/ (runtime sizes from the release assets on GitHub)
15. Electron `autoUpdater`: https://www.electronjs.org/docs/latest/api/auto-updater
16. electron-builder auto-update: https://www.electron.build/docs/features/auto-update/
17. Fyne issue 90, right-to-left text: https://github.com/fyne-io/fyne/issues/90
18. Gio news, bidirectional text: https://gioui.org/news/2022-11 ; colour emoji: https://gioui.org/news/2023-03
19. Gio news, 2026-09: https://gioui.org/news/2026-09
20. Gio `x/notify`: https://pkg.go.dev/gioui.org/x/notify
21. Tauri, signing for macOS: https://v2.tauri.app/distribute/sign/macos/
22. Apple developer news, Gatekeeper in macOS Sequoia: https://developer.apple.com/news/?id=saqachfa
23. Apple support, opening an app from an unknown developer: https://support.apple.com/en-us/102445
24. The Eclectic Light Company, Apple Silicon needs signed code: https://eclecticlight.co/2020/08/22/apple-silicon-macs-will-require-signed-code/
25. Microsoft, SmartScreen reputation: https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation

## How this was written

Written on 2026-12-13 during the overnight work on the PWA's desktop behaviour, when "the desktop version" in the author's request could mean either the PWA on a computer or `clients/freesia-desktop/`. The internal facts come from the repository; the external ones were checked on the web the same night, each with its link.
