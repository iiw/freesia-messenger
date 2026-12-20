# Wrapping the PWA for the desktop: two walls

## Situation

Before choosing a stack for `clients/freesia-desktop/`, or before putting the PWA's code into Tauri, Wails, Electron or any system webview.

## Essence

The PWA refuses to start without a service worker and keeps every file in OPFS (`createSyncAccessHandle` in a worker). Two webviews lack one of them (checked on 2026-12-13, links in [docs/research/desktop/](../docs/research/desktop/README.md)):

- **Linux, WebKitGTK** (Tauri, Wails): `navigator.storage` does not exist at all, so no OPFS (WebKitGTK 2.52.6, October 2026).
- **macOS, Tauri's `tauri://` scheme**: no service workers; the localhost plugin is the known workaround.

Fyne has no right-to-left text, and the PWA has Arabic and Urdu.

## Solution

Read the options table in `docs/research/desktop/README.md` first. The author wants a separate desktop client later (see [settled-client-ui-decisions.md](settled-client-ui-decisions.md)), stack not chosen; until then a computer uses the installed PWA (Chrome or Edge on every system, Safari 17 "Add to Dock" on macOS 14+), and desktop behaviour goes into the PWA without a desktop layout.

## Source

Overnight work of 2026-12-13; the author's open question in `freesia-plan.md` section 10. Facts from a web check by an agent, links checked to answer 200 and two claims read in the pages.
