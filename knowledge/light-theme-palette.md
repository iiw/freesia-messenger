# The light theme's cream: how the author tunes it

**Situation.** The author says the light theme looks yellowish, too warm or too cold, or asks for a "more natural", "paper-like" background in clients/freesia-pwa.

**Essence.** On 2026-12-18 the author found the page (`#FBF9F2`, OKLCH chroma 0.0095, hue 94) "a little yellow" and asked for something closer to paper. Shown three new neutral papers (`#F9F9F7`, `#FAF9F6`, `#F8F7F4`), the author still liked the current cream best and asked for "gradations from it, less yellow". They chose the step with 25% less chroma, `#FAF9F4` (PWA 128); after seeing it on the Android emulator next to the old one they moved one step further, to 40% less: `#FAF9F5` (PWA 129). Show a step on a device screen before settling: the mockups alone were not enough to decide. The cream of the petals stays the page's character; the author tunes it rather than replacing it.

**Solution.** Change the whole light family together, not the page alone: `--background`, `--card`, `--secondary`, `--muted`, `--accent`, `--faint`, `--border`, `--input`, `--bubble-in` in css/app.css, and keep `theme-color` in index.html and `background_color`/`theme_color` in manifest.webmanifest equal to `--background` (iOS paints the status bar with it, see [pwa-browser-testing.md](pwa-browser-testing.md)). Scale each colour's chroma in OKLab by one factor, with lightness and hue kept: the contrast of every text colour then stays as it was (4.64:1 for `--muted-foreground` on `--muted`, the tightest pair). The green accent and the user's own bubbles are not part of it.

| Step | page | card | muted | faint | border | bubble-in |
|---|---|---|---|---|---|---|
| before (chroma ×1) | `#FBF9F2` | `#FFFEFA` | `#F1EEE2` | `#F6F3E9` | `#E6E1D1` | `#EFEBDF` |
| ×0.75 (PWA 128) | `#FAF9F4` | `#FFFEFB` | `#F0EEE5` | `#F5F3EB` | `#E5E1D5` | `#EEEBE2` |
| chosen, ×0.6 (PWA 129) | `#FAF9F5` | `#FFFEFC` | `#F0EEE7` | `#F5F3ED` | `#E4E1D7` | `#EDEBE4` |
| ×0.45 | `#FAF9F6` | `#FEFEFC` | `#EFEEE8` | `#F4F3EE` | `#E3E1DA` | `#EDEBE6` |

**How to verify.** On the Android emulator ([android-emulator-pwa-testing.md](android-emulator-pwa-testing.md)) the installed version waits; apply it as the Update button does, through DevTools (`adb forward tcp:9333 localabstract:chrome_devtools_remote`, then `registration.waiting.postMessage({type:'update'})` and a reload), take `adb exec-out screencap -p` and read a page pixel with PIL; a before and after pair side by side is what the author judges by. Show the steps side by side as small chat mockups (a page, an incoming and an own bubble, a date pill, the composer) before changing code; the author picks one. In the browser pane check `getComputedStyle(document.body).backgroundColor` and the `theme-color` meta after clearing the service worker.

**Rejected.** New neutral palettes not derived from the current one: the author preferred the current cream.

**Source.** Author's words, 2026-12-18: «цвет фона немного желтит - предложи для светлой темы более естественный цвет, ближе к Бумаге»; then «больше всего нравится вариант как сейчас, от него отталкивайся и сделай градации менее желтые»; chose «ступень 1 - минус 25%»; after the emulator screenshots, «давай сделай ступень 2 и заново в эмуляторе покажи».
