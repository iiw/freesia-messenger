# The author's words go into the repository in English

## Situation

Writing a knowledge entry, a plan item or a commit message that cites what the author said. The author writes in Russian; CLAUDE.md asks to keep "the user's words" as the source of a piece of knowledge, and also says all documentation is in English.

## Solution

Quote the author in an English translation, in plain double quotes: `The author: "leave it as it is"`. Translate the meaning closely and do not polish it. Never paste the Russian original into a file of the repository.

Russian stays only where it is data, not prose: strings of the Russian translation (`«Клиенты»` on the landing, with the English meaning next to it), test inputs, examples of hyphenation or plural forms, and text a script sends.

## How to verify

List the Cyrillic lines of the repository outside `clients/freesia-pwa/locales/` and `landing/messages/`, for example with Python, matching the code points U+0400 to U+04FF. Every line left must be data as above.

## Source

2026-12-20, after version 1 was pushed: the author saw a Russian quote in `knowledge/signed-commits.md` and wrote "it says it in Russian, as a quote there". All the quotes in `knowledge/` were translated then.
