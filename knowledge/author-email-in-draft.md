# The author's e-mail in the draft is intentional

## Situation

A check for personal data in the repository finds an e-mail address in `spec/draft-buzanov-freesia.md` (the `author` block of the front matter) and in its renderings, `.txt` and `.html` ("Author's Address").

## Essence

CLAUDE.md forbids committing personal information. The author's own contact address in the Internet-Draft is an exception the author asked for on 2026-12-10: the IETF Datatracker expects a contact address for every author of a draft. Keep it there. The second allowed place is the landing's author page, `landing/app/[lang]/contact/page.jsx` (the `AUTHOR` constant), which the author asked for on 2026-12-19. Do not copy it anywhere else: not into the plan, the README, the knowledge base, translations or commit messages.

## Source

The landing page: the author, 2026-12-19: "a contact author page with my name and e-mail", and "the contact author link only in the footer" (the top bar has only the name and GitHub).

The author's answer to the question about the draft's author block, 2026-12-10 (translated): "The name is right, the e-mail is …".
