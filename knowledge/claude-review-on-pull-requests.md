# Claude reviews pull requests on GitHub

## Situation

A pull request is opened, Claude's review is missing or suspiciously quick, or its model has to change. The review is `.github/workflows/claude-code-review.yml`; it runs on the author's Claude subscription (secret `CLAUDE_CODE_OAUTH_TOKEN`, valid for a year).

## Essence

- **A green `claude-review` check does not prove a review.** Look for a comment by `claude`, or read the run: `gh run view <id> --log`. A pull request that adds or changes the workflow file is skipped with "Workflow validation failed": the file must be the same as in `main`. So a change of the workflow can only be tried after it is merged.
- The plugin skips drafts, trivial changes and pull requests that Claude has already commented on: new commits get no second review.
- **The model is set in two places.** `--model` and `--effort` in `claude_args` apply to the main session. The plugin starts its own agents by alias: `haiku` for the checks before the review, `sonnet` for the summary and the CLAUDE.md rules, `opus` for bugs. The alias `opus` means the newest Opus known to the Claude Code version that the action installs, which can be older than the latest release (on 2026-12-29 it installed 2.1.345; Opus 5.6 came with 2.1.354). `ANTHROPIC_DEFAULT_OPUS_MODEL` in the job's `env` sets it.
- Agents on the main session's model take its effort; agents on another model do not.

## Solution

No run at all, or a red one that says "The commit this run started from has a workflow file that differs from its copy on the repository's default branch": the pull request was reopened within a minute of a merge into `main`, and GitHub started from the old trial merge, `refs/pull/<number>/merge`. "Re-run" uses the same commit and fails again. Instead:

1. Check that the trial merge has the new `main` as its first parent: `git fetch origin refs/pull/<number>/merge && git log -1 --format=%p FETCH_HEAD`.
2. Delete Claude's earlier comment on the pull request, if there is one.
3. Close and reopen the pull request.

## How to verify

To see which model and effort a Claude Code version sends without an account, start it with `ANTHROPIC_BASE_URL` pointing to a local HTTP server that prints `model` and `output_config` from the request body, and with a made-up `ANTHROPIC_API_KEY` and an empty `CLAUDE_CONFIG_DIR`. Version 2.1.352, older than Opus 5.6, sends `claude-opus-5-6` and `high` unchanged. In a real run the log shows `"model"`: on pull request 4 Opus 5.6 worked for 4.5 minutes in 17 turns, Sonnet 5.5 before it for 26 seconds in 5 turns; both found no issues.

## Source

Setting up the review, 2026-12-29; https://code.claude.com/docs/en/github-actions and the plugin's `code-review.md` in `anthropics/claude-plugins-official`. The author asked for Opus 5.6 with high effort.
