# Emoji the device's font does not have

## Situation

A picker offers emoji of the current Unicode version, and on an older system some show as boxes, or a joined one as two or three pictures in a row.

## Essence

The page cannot ask a font which emoji it has. The width tells: an emoji that is drawn as one picture is as wide as any other; a missing one (a box) or a broken-up sequence is narrower or wider.

## Solution

`drawable()` in `clients/freesia-pwa/js/ui/emoji.js`: measure with a canvas and leave out what differs from 😀 by more than a tenth. Two exceptions: flags stay (systems that draw them as two letters do so for all), and if more than half of a group would go, the measure is wrong and all stay.

The list itself is Unicode's (`tools/emoji/make.mjs` makes `vendor/unicode-emoji/emoji.js`). A reaction is written in its fully-qualified form: input methods leave U+FE0F out, and `❤` and `❤️` are two texts for the protocol.

## Source

Version 2 of the PWA, 2026-12-31; seen in Chromium on Linux with an older Noto Color Emoji.
