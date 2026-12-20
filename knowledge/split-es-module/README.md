# Splitting a large PWA module without a bundler or a linter

| File | Purpose |
|---|---|
| [split.py](split.py) | Moves top-level declarations (with the comments right above them) from one `js/ui` module to others, exports what another file now needs and rewrites every `./x.js` import in `js/ui` |
| [freecheck.py](freecheck.py) | After a move: names used but not imported, imports never used, imported names their module does not export |

**Situation.** A file in `clients/freesia-pwa/js/ui/` has grown past what one reads at once (`chat.js` reached 1733 lines, `dom.js` 596 on 2026-12-13), and it should become several modules. There is no bundler, no ESLint and no TypeScript, and third-party npm packages may not be run, so nothing reports a missing or stale import except the browser at run time.

**Essence.** A move by hand breaks in three quiet ways: a doc comment stays behind or sticks to the wrong function, an import is missing (only the screen that calls the function fails, later), and a cycle appears between the new modules. `node --check` sees none of these. The tests import only a few UI modules, so they pass anyway.

**Solution.**

1. Clean up the file first: put each doc comment directly on its declaration, split a comment shared by two constants, and delete the `// ---- section ----` lines (each new file is one section).
2. Map who uses what before choosing the files. List the top-level names, then for each one the functions that use it. A helper used by two new files goes to the lower layer (`keepFocus` went to `dom.js`, not `composer.js`). A constant goes to the file of the function that uses it (`VIDEO_FRAME_WAIT` to `media.js`, or `media.js` ↔ `message.js` would have been a cycle).
3. Write the plan as JSON, then run the script on a copy, never on the tree:
   ```sh
   S=<scratch>; cp -r clients/freesia-pwa/js/ui $S/uitest
   python3 knowledge/split-es-module/split.py $S/uitest plan.json
   for f in $S/uitest/*.js; do node --check $f; done
   python3 knowledge/split-es-module/freecheck.py $S/uitest clients/freesia-pwa/js
   grep -n "^import.*'./" $S/uitest/*.js     # read the new graph: no cycles
   ```
   Plan format: `{"moves": {"media.js": {"from": "chat.js", "header": "// ...", "names": ["jpegOf", "viewMedia"]}}}`.
4. Apply the plan to the tree, then do the follow-up steps:
   - fix test imports (`test/feed.test.js` imported from `js/ui/chat.js`);
   - add the new files to the shell list of `sw.js`: `test/shell.test.js` fails until they are there;
   - raise `VERSION`;
   - fix every "`fn()` in `js/ui/x.js`" in `docs/architecture.md`, `knowledge/` and the CSS comments. A script that looks up where each function is defined now does the backticked ones; plain mentions need reading.
5. Check it in the browser pane (see [pwa-browser-testing.md](../pwa-browser-testing.md)). Before reloading, fetch every module with `{cache: 'reload'}`, including the new ones.

**How to verify.**

- A run of `split.py` with `{"moves": {}}` on a copy changes nothing (`diff -r` is empty).
- After the move, `freecheck.py` shows only its known noise.
- The tests pass.
- In the browser pane, the chat list, a chat, its search, the viewer and a menu work with no console error.

**Pitfalls.**

- The browser's HTTP cache kept the old `dom.js` after the split. The page then failed with `SyntaxError: The requested module './dom.js' does not provide an export named 'prefersLessMotion'`, although the tree was right. `freecheck.py` proved the imports correct; fetching every file with `{cache: 'reload'}` fixed it.
- Name detection is by regular expressions. A local `let later` in `main.js` looked like a use of `later()`, so the script now skips names declared anywhere in a file. Parameters (`current`, `running`) looked like imports too, so it only adds imports of names that moved or that the file imported before.
- Known noise in `freecheck.py`: modules that `main.js` loads with `import()` (`App`, `Push`, `OPFSFileStore`, `describeError`), and the object method `open()` in `chat.js`.

**Rejected options.**

- ESLint `no-undef`: a third-party package, not to be run.
- Moving by hand with an editor: the first try left the JSDoc of `h()` on top of `SPRITE`.

**Source.** The refactoring of the overnight code, 2026-12-13 (commit "refactor(pwa): split the chat screen and the DOM helpers into modules"). The author asked to "go over the code written overnight with a refactoring".
