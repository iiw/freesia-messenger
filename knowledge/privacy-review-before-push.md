# Checking a commit for private data before it goes public

## Situation

A branch is about to be squashed into `main` and pushed to the public repository, or the author asks for a privacy review of a commit. CLAUDE.md forbids secrets and personal data in the repository. The author's e-mail is allowed only in the draft's author block and on the landing's contact page ([author-email-in-draft.md](author-email-in-draft.md)).

## Essence

A grep for the stand's address is not enough. The review of 2026-12-20 found, after that grep came back clean:

- the name of the server that runs the test stand and the path of the private stand repository in four knowledge files;
- a session scratchpad path (`/private/tmp/claude-…/s/<session id>/scratchpad`) in a shell snippet in `knowledge/pwa-browser-testing.md`.

Knowledge files collect such details because they are written right after work on the stand. Code and tests had none.

## Solution

Scan the files the commit will hold (`git ls-files`), not the working tree, and use Python: macOS `grep` here is ugrep, and its `-P` and long `.{0,N}` patterns fail ("exceeds complexity limits").

1. **Addresses.** Every IPv4 literal, classified with `ipaddress`. Expected: loopback, `0.0.0.0`, the documentation ranges (192.0.2.x, 198.51.100.x, 203.0.113.x), the example subnet in `server/compose.proxy.yaml`, the blocked ranges in `server/internal/push/push.go` and their tests, and section numbers in the rendered draft. Anything in 192.168.x, 10.x, 172.16-31.x outside those, or any real public address, is a finding.
2. **E-mails.** Only `@example.org`, test push endpoints, and the author's address in the two allowed places.
3. **Names and places.** Hosting providers, registrars, tunnels, the stand's server type, the private repository's name or path, `/Users/`, `/private/tmp`, `/var/folders`, UDIDs, device and network names.
4. **Secrets.** Tracked `.env`, key, certificate or database files; `KEY=`, `TOKEN=`, `PASSWORD=` with real-looking values; long base64url or hex strings outside `spec/`, tests and vendored code. Check that the ones left (the landing's `lib/vector.js`) come from `spec/test-vectors.json`.
5. **The author's quotes.** List every Russian quote in `knowledge/`, `docs/` and the plan, and read them: they must be design decisions, not personal facts.
6. **Pictures.** `exiftool -a -G1 -s` on every binary file: no GPS, device, software or author tags. Then look at them. Join them into contact sheets (`magick a.png b.png -resize x560 +append sheet.png`; `montage` fails without a font) and check that only test contacts and invented demo chats are visible.
7. **The commit itself.** `git cat-file -p main`: the author name, e-mail and time zone must match the commits already on `origin/main`. The message must name no stand or address.

Fix in the branch, then build the squash again. Use `git merge --squash` on `main`, which leaves the branch untouched as a backup. A squash commit that was not pushed is rebuilt with `git reset --hard origin/main` on `main` and a new `git merge --squash`.

## How to verify

`git rev-parse 'main^{tree}'` equals the branch's tree, `git log --show-signature -1` prints "Good signature", and the scans above print only the expected entries.

## Source

Squash of `feature/server-and-clients` into `main`, 2026-12-20. The author: «выполни все проверки, даже если там скачивание пакетов требуется, сделай селф ревью коммита по приватности».
