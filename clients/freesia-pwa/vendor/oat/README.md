# Oat, vendored

[Oat](https://oat.ink) 1.1.0 by Kailash Nadh (MIT, see `LICENSE`), copied from the npm package `@knadh/oat` and maintained here as our own code: nothing is pulled in or updated automatically.

Changes from upstream, so that the layout mirrors for right-to-left languages:

- `css/alert.css`: the variant border uses `border-inline-start-*` instead of `border-left-*`.
- `css/badge.css`: the remove button uses `inset-inline-end` instead of `right`.
- `css/button.css`: `border-inline-end-color` instead of `border-right-color`.
- `css/form.css`: the select arrow and the switch thumb move to the other side under `:dir(rtl)`; the thumb uses `inset-inline-start`.
- `css/toast.css`: `left`/`right` placements use `inset-inline-start`/`inset-inline-end`.

The minified bundles of the package are not copied: the client loads `oat.css`, which imports the files of `css/` in the upstream order, and the modules of `js/` directly.
- The four small SVG images that upstream inlines as `data:` URLs (the accordion chevron, the select arrow, the checkbox tick and the radio dot) are moved to `img/`, because the client's Content Security Policy allows images only from its own origin.

Changes from upstream for touch screens and motion (2026-12-12):

- `css/button.css`: the `:hover` background of buttons and of `::file-selector-button` applies only under `@media (hover: hover)` (on a phone a tap left the hover colour on), and the 1px `translate` on `:active` is gone (the app scales a pressed button through `data-pressed` instead, see `css/app.css`).
- `css/animations.css`: under `prefers-reduced-motion: reduce` the busy spinner (`[aria-busy="true"]::before`) and the app's waiting download ring (`.ring.spin`) keep turning at 1.5 s per turn; the general rule would stop them, and a spinner that stands still does not say that the app is working. The exception has to live in this layer: an `!important` declaration in an earlier layer beats one in the app's later layer.

Changes from upstream for touch screens (2026-12-18):

- `js/tooltip.js`: no tooltip after a tap. The last pointer event (`pointerdown`, `pointermove`) tells a finger from a mouse; while it is a finger, mouse and focus events only hide the tooltip. Chrome on Android sent a mouseover after each tap and focused the button, and the tooltip stayed on screen until a scroll. A `focusin` shows a tooltip only for `:focus-visible` (a keyboard), not for the focus a click gives.
