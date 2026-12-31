# Changing sizes and gaps in the PWA: measure them in screenshots

## Situation

The author says that something in the PWA is bulky, too high or too far from its neighbour, or you change a size or a margin in `clients/freesia-pwa/css/app.css`.

The author wants such work finished before being called: "check it visually yourself, measure the distance in pixels in screenshots, tune it until it is optimal, and only then call me".

## Essence

- The numbers in a rule are not what the screen shows. A chip of a reaction had `block-size: 1.75rem` (28 px) and was 40 px high: the rule for the app's buttons (`min-block-size: 2.5rem`) also applies to a button with `all: unset`, because its selector is more specific. A small button needs `min-block-size: 0` in a rule on `button.<class>`; its touch area then comes from an `::after` with a negative `inset`.
- The distance the eye sees is between ink and ink, not between boxes: the line box of a text (24 px) adds 4 to 8 px below its letters. Two boxes 6 px apart look 9 to 14 px apart.

## Solution

1. Take the picture in Chromium with Playwright: 393×852, `deviceScaleFactor: 3`, `isMobile`, `hasTouch`; save the boxes of the elements (`getBoundingClientRect`, a `Range` for the last line of a text) as JSON next to it.
2. In Python (Pillow, numpy) find the rows between the boxes that differ from the bubble's colour by more than 60: the last one is the lowest ink of the text. Divide by 3. Under a round thing (a file's icon) take the lowest row over its whole width: near its edge the gap measured 11 px where it was 8, and a rule was changed for nothing.
3. Compare the old and the new page side by side, with one line and with several, own and others' messages, many chips, a picture, a file, a reply, the dark theme, Arabic and 200 % text.

Values of a text with a reaction, in px (2026-12-31): letters to chip 5, chip 24 high, chip to the edge of the bubble 7; a bubble with one line 64 high (84 before, 108 with the time on a line of its own).

## How to verify

`document.elementFromPoint` over a vertical line through the chip counts the px that react to a press: 34 (2 above the chip, 8 below it).

Also tap every 4 px down through the bubble (`page.touchscreen.tap`) and note what opens. The browser moves a tap by some 6 px to the nearest button, so an area of a button that reaches 8 px into the text takes the whole lower half of a one-line message: a tap on the words opened the list of reactions instead of the menu of the message. A press area grows away from the text, not over it.
