# Message text is shown as plain text: no clickable links

**Situation.** Before making links, mentions, Markdown or any other formatting in message text active in a client.

**Essence.** The draft's "Client Requirements" say decrypted data, message texts included, MUST be displayed as plain text and MUST NOT be interpreted as markup or code. Turning a URL into a clickable link is interpreting the text, so it is a change against the draft, not a UI detail. On 2026-12-13, while polishing the PWA for computers, clickable links were left out for this reason and put to the author as a question.

**Decision (2026-12-13).** Asked whether to make links clickable, the author answered "as the draft says": links stay plain text. Do not propose clickable links again unless the author brings it up.

**Solution.** If the author ever asks for links: If they want links, the draft's requirement has to say what is allowed (for example: only `http`/`https` URLs, shown exactly as written, opened with `rel="noopener noreferrer"`, no previews fetched), and the change goes into the draft in the same commit.

**Source.** `spec/draft-buzanov-freesia.md`, section "Client Requirements"; session of 2026-12-13.
