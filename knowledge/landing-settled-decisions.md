# Settled decisions about the landing page

## Situation

Adding, removing or moving a button, a link or a page of `landing/`, or writing in any public text where the app is opened or the server is downloaded. How the page is built is in [static-next-landing.md](static-next-landing.md); how its text is written, in [readme-writing-style.md](readme-writing-style.md).

## Decisions

Each was made by the author; do not reopen one without a new reason.

- **The buttons under the hero** (2026-12-20): "Clients" first, then "Get Server", then the specification. The author: «в наборе кнопок надо первым пунктом поставить Clients, который ведет на отдельную страницу лендинга… Второй кнопкой должно быть Get Server, тоже ведет на гитхаб, в раздел релизы».
  - The label on the page is "Get the server". That wording is mine: the page writes sentence case and full phrases ("Read the specification"). The author named the button "Get Server".
  - The same three buttons close the main page, in the order of "Three ways to use Freesia" (use, host, write). That placement is mine too.
  - In translation the first button says "client apps" in eleven languages and the second "download the server" in all but two: the audits' findings, not the author's words ([landing-tools](landing-tools/README.md), "New text in 19 languages"). The Russian labels are «Клиенты» and «Скачать сервер»: «клиенты» is the word of the author's own message, and «Скачать сервер» the author had not seen as of 2026-12-20.
- **No "Read the code" button** (2026-12-20): «Read the code кнопку нужно убрать с лэндинга, она дублирует функционал». The GitHub button of the top bar does that job. Do not bring back a second link to the repository's front page among the buttons.
- **The clients page** (2026-12-20), `/<code>/clients/`: «PWA — ведет на freesia-web.org, CLI — ведет на github, и прочее будет добавляться… полноценную страницу с клиентами но без скриншотов, максимально компактную».
  - A card per client, no pictures, two sentences each. A new client is a new card (the landing's README, "The clients' page").
- **Where the project's own copy of the web app lives**: `https://freesia-web.org/` (the author, 2026-12-20). It is written once, as `WEB_APP` in `landing/lib/links.js`. On that day the name did not resolve yet, and the repository had no release: both links lead nowhere until the author publishes them.
- **GitHub in the top bar and the footer, with its logo** (2026-12-19): «в футере и хедере ссылки на гитхаб с лого как это принято на технологических лэндингах».
- **The author's page** (2026-12-19) holds the author's name and e-mail, and its link stands in the footer only: «страницу contact author с моим именем и имейл», then «ссылку contact author только в футере». The e-mail is allowed there: [author-email-in-draft.md](author-email-in-draft.md).
- **Phone and computer** (2026-12-19): «дизайн лендинга должен быть респонсивный, ну или хотя бы выглядеть норм и на телефоне и на компьютере». Look at every change at phone and computer widths before showing it.

## Pitfalls

- A link to a page of the site in the footer (the clients page) was added without asking, since the author's page has no other way there. If the author objects, it is one line of `landing/lib/chrome.jsx` and one rule of `scripts/check.mjs`.
- The plan's open question "Official instances" is only half answered: the web app has an address, a public server and its invite codes do not. Do not write that the project runs a server.

## Source

The author's messages of 2026-12-19 and 2026-12-20 about the landing page, quoted above.
