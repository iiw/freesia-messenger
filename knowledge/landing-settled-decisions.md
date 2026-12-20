# Settled decisions about the landing page

## Situation

Adding, removing or moving a button, a link or a page of `landing/`, or writing in any public text where the app is opened or the server is downloaded. How the page is built is in [static-next-landing.md](static-next-landing.md); how its text is written, in [readme-writing-style.md](readme-writing-style.md).

## Decisions

Each was made by the author; do not reopen one without a new reason.

- **The buttons under the hero** (2026-12-20): "Clients" first, then "Get Server", then the specification. The author: "in the set of buttons, put Clients first, leading to a separate page of the landing… The second button must be Get Server, also leading to GitHub, to the releases section".
  - The label on the page is "Get the server". That wording is mine: the page writes sentence case and full phrases ("Read the specification"). The author named the button "Get Server".
  - The same three buttons close the main page, in the order of "Three ways to use Freesia" (use, host, write). That placement is mine too.
  - In translation the first button says "client apps" in eleven languages and the second "download the server" in all but two: the audits' findings, not the author's words ([landing-tools](landing-tools/README.md), "New text in 19 languages"). The Russian labels are «Клиенты» ("Clients") and «Скачать сервер» ("Download the server"): «клиенты» is the word of the author's own message, and «Скачать сервер» the author had not seen as of 2026-12-20.
- **No "Read the code" button** (2026-12-20): "the Read the code button must go from the landing, it duplicates functionality". The GitHub button of the top bar does that job. Do not bring back a second link to the repository's front page among the buttons.
- **The clients page** (2026-12-20), `/<code>/clients/`: "PWA leads to freesia-web.org, CLI leads to GitHub, and others will be added… a full page with the clients but without screenshots, as compact as possible".
  - A card per client, no pictures, two sentences each. A new client is a new card (the landing's README, "The clients' page").
- **Where the project's own copy of the web app lives**: `https://freesia-web.org/` (the author, 2026-12-20). It is written once, as `WEB_APP` in `landing/lib/links.js`. On that day the name did not resolve yet, and the repository had no release: both links lead nowhere until the author publishes them.
- **GitHub in the top bar and the footer, with its logo** (2026-12-19): "links to GitHub with the logo in the footer and the header, as is usual on technology landing pages".
- **The author's page** (2026-12-19) holds the author's name and e-mail, and its link stands in the footer only: "a contact author page with my name and e-mail", then "the contact author link only in the footer". The e-mail is allowed there: [author-email-in-draft.md](author-email-in-draft.md).
- **Phone and computer** (2026-12-19): "the landing's design must be responsive, or at least look fine on both a phone and a computer". Look at every change at phone and computer widths before showing it.

## Pitfalls

- A link to a page of the site in the footer (the clients page) was added without asking, since the author's page has no other way there. If the author objects, it is one line of `landing/lib/chrome.jsx` and one rule of `scripts/check.mjs`.
- The plan's open question "Official instances" is only half answered: the web app has an address, a public server and its invite codes do not. Do not write that the project runs a server.

## Source

The author's messages of 2026-12-19 and 2026-12-20 about the landing page, quoted above.
