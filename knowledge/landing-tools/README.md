# Tools for checking and translating the landing page

| File | Purpose |
|---|---|
| [breaks.py](breaks.py) | Breaks the built landing page 50 ways, one at a time, and reports whether `scripts/check.mjs` names each fault; restores every file |
| [boxes.js](boxes.js) | A page script: every language's page at the tab's width, and which text leaves its box |
| [nocsp.sh](nocsp.sh) | Copies the build without its content policy, so that `boxes.js` may fetch the other pages |
| [keyat.js](keyat.js) | A page script: where the figure's key stands along its road at given scroll positions (for the pane and for `wi.py`) |
| [seed.py](seed.py) | Puts the new strings of `en.json` into the other 18 language files, in English and in place, for translators to replace |
| [pdfpages.swift](pdfpages.swift) | Renders every page of a PDF to PNG (macOS has no poppler; `sips` renders only page 1) |

## Situation

A change to `landing/`: new or reworded text in 19 languages, a new rule in `scripts/check.mjs`, or anything that should also look right on paper. The page itself is described in [static-next-landing.md](../static-next-landing.md).

## New text in 19 languages

1. Write the English into `messages/en.json` and have a fresh agent check every claim against the README, the draft and the code before anyone translates: every string the check changes afterwards is translated twice.
2. `python3 knowledge/landing-tools/seed.py <scratch>/seeds.json` copies the new strings into every language file where `en.json` has them. The diff of a language file is then additions only, and a translator edits strings in place instead of rebuilding JSON. Run it again if the English changes before the translation is done: it refreshes strings that still hold an older English wording. Keep the state file for the whole task; without it an old wording left in a file is found by nobody.
3. Translators work on separate files at the same time (three agents: de es fr pt tr id vi / zh ja ko ar ur / hi bn mr ta te). Tell each one never to touch another language's file and never to run `git checkout`, `git stash` or `git restore`. Russian is the author's language: write or read it yourself.
   - Subagents have the browser pane too, and a call without a `tabId` goes to the fronted tab: an auditor opened a built page there and cut off a box check halfway ("The page navigated while this script was running"). Run page scripts in a tab of your own and pass its `tabId` in every call. The pane holds four tabs: reuse one whose server is gone (`lsof -nP -iTCP:<port> -sTCP:LISTEN` prints nothing).
   - A translator checks its own files with `node scripts/check.mjs | grep -E "^(xx|yy)[.:/]"`: a fault of a string prints as `xx.key`, a phrase from `AVOID` as `xx: "…" is back`, a fault of a built page as `xx/`. A grep for the dot alone hides the other two.
4. Give the translators what cannot be seen from the string:
   - what a label stands next to. A caption under a number ("2 / cryptographic algorithms in the protocol", "5 / commands a client can send") must be written for that number: Russian takes "алгоритма" after 2 and "команд" after 5.
   - the app's own word for a feature: `clients/freesia-pwa/locales/<code>.json` is keyed by the English text ("Free space taken by files").
   - which words stay as they are (Freesia, Go, the literal "Hello" of an example) and which numbers must survive (`check.mjs` looks for 297 and 256 in every caption, in any script's digits).
5. `npm run check` fails while a phrase of two words or more still equals the English, so a forgotten string cannot ship. A single word is let through (GitHub, E-mail).
6. Three back-translation auditors, fresh agents in the translators' groups, then the fault phrases into `AVOID` in `check.mjs`. An auditor translates each new string back into English from the target text alone, then compares; it also gets the questions the translators raised. On 2026-12-20 they read 238 strings (14 keys in 17 languages) and found one fault: Indonesian "salah satunya bisa diunduh lagi" said that only one of the files can be downloaded again. What they confirmed, so that nobody "fixes" it later:
   - A caption under a number is written to follow the number, and the markup puts the number first (`<li><b>5</b> <span>…</span></li>`): read aloud, each item is one sentence. The first markup, a `<dl>` with the caption before the number turned round by CSS, was read caption first.
   - Turkish, Hindi, Marathi and Bengali put the counted noun right after the number and the verb or place after it ("5 komut…", "2 क्रिप्टोग्राफ़िक एल्गोरिदम हैं, प्रोटोकॉल में"): the neutral order would start with "in the protocol" and make the number count protocols. Tamil and Telugu write the commands as an object ("5 கட்டளைகளை ஒரு கிளையன்ட் அனுப்ப முடியும்").
   - Arabic nouns follow the number's class: 2 takes the dual, 3–10 the plural, 11–99 the singular accusative, hundreds the singular genitive. A changed number changes the caption (the landing's README says so beside `lib/facts.js`).
   - Bengali captions have no classifier (টি) after the number, as headlines do; in running text that would be a fault.
   - "Contact" in the figure is 相手 in Japanese and 상대방 in Korean (the other party), not the app's word for a saved contact. "Multiple of 256" is गुणज, গুণিতক, पट, மடங்கு, గుణిజం; Urdu paraphrases it.
   - Joiners an editor does not show: Telugu puts U+200C between a borrowed word ending in a consonant and its ending (సర్వర్‌లో), Bengali র‍্যান্ডম holds U+200D. Compare code points with the older strings of the same file, not the look.
7. Keep the English originals in a file of their own and name it in the auditors' brief as the thing to read last. With the originals at the brief's end, the tool that reads the brief shows them at once and the audit is no longer blind: one auditor then paid for five more agents to back-translate from files holding the target text only.
8. An auditor can try a label on the built page before any file changes: swap the button's text on the copy without the policy (below) and run `boxes` at a few widths.

On 2026-12-20 the clients' page went through the same steps: 12 strings in 17 languages, 204 read back. No mistranslation; six strings changed, and three labels on the auditors' advice. Settled there:

- **"Clients" on a button.** The bare word is the stock menu item for customers in French, Spanish, Portuguese and Indonesian ("Klien Kami"), and the loanword's everyday sense in Arabic, Urdu, Hindi, Bengali, Marathi, Tamil and Telugu; five blind readers of the Indic pages took it for customers first. Those eleven say "client apps" in the title and the tab's name, and keep the bare word inside sentences: Applications clientes, Aplicaciones cliente, Aplicativos cliente, Aplikasi klien, تطبيقات العميل, کلائنٹ ایپس, क्लाइंट ऐप, ক্লায়েন্ট অ্যাপ, क्लायंट ॲप, கிளையன்ட் செயலிகள், క్లయింట్ యాప్‌లు. German "Clients", Turkish "İstemciler", Vietnamese "Ứng dụng khách", 客户端, クライアント and 클라이언트 mean software already. English and Russian keep the author's own word.
- **"Get the server" is "download"** in every language but Arabic (احصل على الخادم, definite as in English) and Japanese (サーバーを入手する, the App Store's "Get"). The plain verbs for "get" mean rent, buy or receive (German "holen", Turkish "alın", Vietnamese "nhận"), and without an article Chinese, Korean and Urdu read "get yourself a server". Chinese is 下载服务器程序, since 下载服务器 also reads as the noun "download server"; Vietnamese is "Tải máy chủ về", since "Tải máy chủ" reads "server load". The older wordings are in `AVOID`.
- **"Current versions" stays literal.** The app's own message says "latest" or "recent" in several languages; on this page that would narrow or weaken the claim.
- **"You build it from source" carries "yourself"** in Turkish, Indonesian, Vietnamese and the five Indic languages (kendiniz, sendiri, tự, खुद, নিজেই, स्वतः, நீங்களே, మీరే): the plain present reads as a habit there, and the word adds neither "must" nor "only".
- **Japanese and Korean say "works on any server"** (で動く, 에서 작동) for "works with": that is how both speak of a client and its server, and Korean 와 함께 작동 is in `AVOID`.
- **Turkish "yani"** only marks an apposition ("in the browser, that is, in current versions of…"); without it the commas read as a list. "{site} adresini açın" puts the case ending on "adresini", so the address needs none.
- **Telugu:** a comma list right after అంటే before one shared postposition reads "X is A, …" first (the file writes "X అంటే A, B" for "X is A, and B"). Repeat the postposition: టెర్మినల్ కోసం, స్క్రిప్ట్‌ల కోసం. Marathi repeats it too (टर्मिनलसाठी आणि स्क्रिप्टसाठी).
- **Arabic card titles are definite** (تطبيق الويب), while the sentence that introduces the same things in `hero.platforms` has them indefinite.
- **Spanish and Portuguese** say "Aplicaciones" and "Aplicativos" in the heading above a card titled "App web": the long word is the wider one and also covers a command-line program.

## Changing check.mjs

Run `python3 knowledge/landing-tools/breaks.py` after `npm run build` with the check passing. It prints `caught` or `MISSED` for each break and `ALL CAUGHT` at the end. Add a break for every new rule: a rule nobody has seen fail may be testing nothing ([vacuous-vector-tests.md](../vacuous-vector-tests.md)). `one()` breaks a file that is there, `new()` adds one that is not (a page the check does not know, a stylesheet outside `_next/`) and removes it with the folders made for it.

The check compares, it does not search: the page's policy is built again from the page's own scripts and must equal the one in the page, so a longer policy or another hash fails without a rule for each case. A rule that looked for the policy's beginning passed `… script-src 'sha256-…' https: 'unsafe-inline'; connect-src *`. The check also opens every `.html` under `out/` (a list of the 40 known pages let any other page through) and looks for `lib/`'s values in the built pages (a build older than `lib/` passed the comparison with the repository and showed the old numbers).

On macOS `fs.existsSync` finds `server/readme.md` for `server/README.md`, and GitHub would answer 404: the check compares each part of a link's path with `fs.readdirSync` of its folder.

`check.mjs` reads values out of `lib/*.js` with a regular expression (`field()`), not by importing them. Its first version stopped at a comma inside a quoted value, and the second took "record: 0x01" from a comment for the `record` field. It now takes a quoted string or a number, and only at a line's start or after `{` or `,`.

`AVOID` in `check.mjs` is one line per language. It was one long literal with several languages on a line, and `id:` stood in it twice: JavaScript keeps the last value of a repeated key and says nothing, so three Indonesian phrases were checked by nobody until a translator read the file. `breaks.py` now brings back a phrase of that first entry.

## The page on paper

```sh
S=<scratch>; "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --no-pdf-header-footer \
  --user-data-dir=$S/prof --print-to-pdf=$S/en.pdf "http://localhost:8098/en/?t=$(date +%s)"
mkdir -p $S/pdf && swift knowledge/landing-tools/pdfpages.swift $S/en.pdf $S/pdf   # p1.png, p2.png, …
```

Paste four or five pages side by side with PIL and read the sheet; one page at a time hides a heading left alone at a page's end.

- `break-after: avoid` on a heading holds between blocks, not between the rows of a grid. The page's sections are grids, so in print they are `display: block` with margins; before that, "In the terminal" stood alone at the foot of a page.
- `break-after: avoid` on a paragraph followed by a tall figure with `break-inside: avoid` made Chrome split the paragraph itself. Keep the rule to headings.
- Print colours are set by hand: text the terminal block shows pale on dark (`.sealed`) printed pale on white until it joined the list of black print colours.
- A box that only holds hidden pictures (the hero's two phones) still takes its height: hide the box.

## Text that leaves its box

The page not scrolling sideways (`document.documentElement.scrollWidth` equal to the width) does not show a word that runs out of a grid cell into the next one, or a column that is wider than its card. [boxes.js](boxes.js) measures every box: an element whose `scrollWidth` is larger than its `clientWidth` (`inner`, or `clipped` where the rest is hidden), and an element that crosses the window's edge (`outer`).

It checks all 19 languages in one call by putting each page's `<body>` into the open document. That needs `fetch`, and the page's own policy forbids it (frames too), so it runs on a copy without the policy:

```sh
S=<scratch>
sh knowledge/landing-tools/nocsp.sh landing/out $S/nocsp     # again after every build
(cd $S/nocsp && exec python3 -I -m http.server 8097 --bind 127.0.0.1)   # in the background
```

In the browser pane open `http://localhost:8097/en/`, run the file's text with `window.boxes = boxes; window.both = async () => (await boxes('')) + ' || ' + (await boxes('clients/')) + ' || ' + (await boxes('contact/'))` after it, then for each width `resize_window` and `await both()`. A resize does not reload the page, so the function stays. One `browser_batch` has a time budget: about eight widths fit in a call with three pages. To keep the answer short, gather the lines (`window.acc.push(await both()); 'ok'`) and print `window.acc.join('\n')` in the call's last step. The pane may be hidden: the script and screenshots work there too.

- Expect `320 /: all 19 fit || 320 /clients/: all 19 fit || 320 /contact/: all 19 fit` at every width. Run many: 320, 340, 360, 375, 390, 412, 430, 480, 520, 560, 600, 640, 680, 720, 768, 820, 900, 960, 1024, 1100, 1200, 1280, 1440, 1680. A fault can live at one breakpoint only: the Japanese list of what the server sees was 7 px wider than its card at 520 px and nowhere else (where the two cards first stand side by side).
- To see that it works, break a rule from the page and run it again: `for (const s of document.styleSheets) s.insertRule('.pitch { width: auto !important }', s.cssRules.length)` brings back the Japanese hero's fault (`ja 321 ["outer DIV.pitch", …]`). A script may change styles; only markup may not.
- It does not see a word broken in an ugly place or one character alone on a last line (Chinese "…的命 / 令" under the number 5, before the captions got `text-wrap: balance`). Look at pictures of the narrow columns in a few scripts as well.
- It does not see a row of buttons that wraps or a label on two lines either. Count them the same way (load each language's `<body>`, then for each button the number of distinct `top`s of its text's `Range.getClientRects()`, and for a row the distinct `top`s of its buttons). Two readings are false: an icon beside the text gives a heading two "lines", and a link centred beside a taller button counts as a second row.
- On the real pages (with the policy) the same test works one page at a time: navigate to each `/xx/` and run the loop's body there.

## Motion tied to the scroll

The key in the figure moves with the scroll ([static-next-landing.md](../static-next-landing.md), Pitfalls). [keyat.js](keyat.js) puts the figure's top at given fractions of the screen's height and reports where the key stands along its road (0 at the sender's phone, 1 at the contact's) and its place on the screen. Replace `STEPS` in its text with a list such as `[0.9, 0.6, 0.4, 0.3, 0.1, -0.1, -0.3, -0.5]`.

- In the browser pane: run the text with `javascript_tool` at 1280×800, 1280×600, 390×844 and 360×640, in English and in Arabic or Urdu (the road is mirrored). Expected on a phone: the key's `y` stays at 0.45 of the height while `along` goes from 0 to 1. On a wide screen: `along` goes from 0 to 1 while the figure's top rises from 0.7 to 0.15 of the height.
- In Safari: open the page in the simulator with a query of its own (`http://localhost:8098/en/?s2`), then `WI_MATCH='en/?s2' python3 knowledge/ios-simulator-page-scripts/wi.py eval "$(sed 's/STEPS/[…]/' knowledge/landing-tools/keyat.js)"`. Safari 26.4 gave the same numbers as Chrome.
- The first reading after a `resize_window` can be stale (one sample said 0.71 between two of 0.00): run the list twice.
- Reduced motion and print show the key in the middle. A whole-page picture with and without `--force-prefers-reduced-motion` shows both states (below).

## Pictures by headless Chrome

- The same `--user-data-dir` caches the HTML: add `?t=$(date +%s)` or the picture shows the page before the last build.
- The first picture after `npm run build` can show empty phones: the build rewrote the screenshots, and the picture was taken while they loaded again. Take it twice, or add `--virtual-time-budget=5000`.
- The window is never narrower than about 500 px, whatever `--window-size` says. Phone widths go through the browser pane (`resize_window` 390×844 or 320×700).
- `--force-dark-mode --blink-settings=preferredColorScheme=0` gives the dark page, `--force-prefers-reduced-motion` the page without animation.
- A URL with a `#fragment` gives a picture of the page's top (the smooth scroll has not moved yet), and with `--force-prefers-reduced-motion` an empty one. For a part far down the page take the whole page in a tall window (`--window-size=1280,7600 --virtual-time-budget=4000`) and crop it with PIL; dark blocks (the terminal, the frame) are easy to find by their rows.
- In the browser pane, `scrollIntoView({ block: 'center', behavior: 'instant' })` on the part wanted and a screenshot after it show one part of a long page; `resize_window` takes `colorScheme: 'dark'`.
- The page has `scroll-behavior: smooth`: a page script that scrolls before a screenshot must use `scrollTo({ top, behavior: 'instant' })`, or the picture shows the way there.
- On the author's Mac `sed` is GNU sed: `sed -i '' 's/a/b/' file` fails with "sed: can't read s/a/b/: No such file or directory" and changes nothing. Edit files with Python, or use `sed -i` without the empty argument.

## Source

The landing's second rework, 2026-12-20 (the author: "sit and think how to make the landing better and more interesting, and do it"): the figure with a real frame, the sizes, the link checks; the three audits and the code review of the same day.
