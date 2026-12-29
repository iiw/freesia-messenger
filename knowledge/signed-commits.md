# Signed commits and tags from Claude Code

## Situation

Committing or tagging in this repository. Every commit and tag must be GPG-signed: the global git config sets `commit.gpgsign=true` and `user.signingkey`. The key is also on the author's GitHub profile, so GitHub shows the signatures as "Verified".

## Essence

The GPG agent uses a terminal pinentry (`/opt/homebrew/opt/pinentry/bin/pinentry`, curses or tty), not a GUI one. A test `gpg --batch --clearsign` from the Bash tool failed. Plain `git commit -S` and `git tag -s` from the Bash tool worked once the key had been used in the user's Terminal panel. That run did not ask for a passphrase. Why the batch test failed is not confirmed. A likely cause is that `--batch` forbids pinentry altogether.

## Solution

1. Try `git commit -S` from the Bash tool first.
2. If signing fails, unlock the key in the user's Terminal panel (`run_in_terminal`), where pinentry can reach a terminal:
   ```
   GPG_TTY=$(tty) gpg -u <signing key id> --clearsign -o /dev/null LICENSE && echo "GPG key unlocked"
   ```
   Then commit from the Bash tool while the agent caches the passphrase.
3. Tags: `git tag -s <name> -m "<message>"`. Push them separately, with `git push origin <name>`.

## How to verify

- Locally: `git log --show-signature -1` and `git tag -v <name>` print "Good signature".
- On GitHub: `gh api repos/iiw/freesia-messenger/commits --jq '.[].commit.verification.verified'` prints `true`.

## Source

First publication of the repository, 2026-12-11. The author asked for commits signed with their GPG key.

## Branches before version 1

CLAUDE.md says the author commits straight to `main` until version 1. For the large first commit of the server and the clients the author asked otherwise: "actually, better commit in a separate branch for now, don't push" (2026-12-12). The work went to the branch `feature/server-and-clients` as signed commits (one per area: server, PWA, CLI, interop, docs, knowledge) and was not pushed. Before committing a large change, ask whether it goes to `main` or to a branch; never push unless asked.

How such a branch reaches `main` (the author's plan for the refactoring, 2026-12-12): when the work is done, squash all local commits of the branch into one signed commit, switch to `main`, cherry-pick that commit, and push only it, so `main` gets one commit with the code:

```sh
git switch feature/server-and-clients
git reset --soft main            # keep the work, drop the branch commits
git commit -S -m "feat: ..."     # one signed commit, Conventional Commits, Co-Authored-By line
git switch main
git cherry-pick -S <that commit>
git log --show-signature -1      # Good signature
git push origin main             # only when the author has asked for it
```

The squash of 2026-12-20 used `git merge --squash` instead of `reset --soft`: on `main`, `git merge --squash feature/server-and-clients` and `git commit -S`. It gives the same tree, and the branch is left untouched as a local backup (the author's wish). Compare `git rev-parse 'main^{tree}'` with the branch's tree. Before the push, check the commit as in [privacy-review-before-push.md](privacy-review-before-push.md).

Until that push the author allowed bug fixes and refactoring to land together, with no compatibility to keep with old stored state or old APIs: "the applications' code has not been pushed or published yet, so all changes can land together" (2026-12-12). That ended on 2026-12-20: version 1 (server, PWA, console client) went to `main` as the signed commit 9c01c04, and freesia-web.org serves the PWA from it. From then on a change may meet real users' stored data and devices, so ask the author before breaking compatibility (my inference, not yet the author's words); new work goes into `feature/<name>` branches (CLAUDE.md), and the old branch `feature/server-and-clients` was deleted on 2026-12-29 after the author kept a private copy: its history must never go to this repository.
