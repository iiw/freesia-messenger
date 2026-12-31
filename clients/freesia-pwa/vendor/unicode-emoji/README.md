# Unicode Emoji, vendored

Every fully-qualified emoji of Unicode Emoji 18.0 (Unicode License V3, see `LICENSE`), 3,963 in all, taken from Unicode's [emoji-test.txt](https://www.unicode.org/Public/emoji/latest/emoji-test.txt). The client offers them for reactions and sends an emoji only in the form this list has it (`js/emoji.js`). The console client holds the same list in a file of its own.

`emoji.js` is made by [tools/emoji/make.mjs](../../../../tools/emoji/make.mjs): the groups and the order of the standard, the skin tones of an emoji after it. For a new version of the standard download the file anew, run the script, raise the version above and `VERSION` in `sw.js`, and update the console client's list as well, so that the clients offer the same.
