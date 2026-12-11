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
