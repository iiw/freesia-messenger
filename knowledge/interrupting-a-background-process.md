# Interrupting a command mid-transfer in a test

## Situation

A manual check must stop a client in the middle of something (a download, an upload, a sync) to see what it keeps, for example `freesia-cli file get` killed partway to check that the next run resumes.

## Essence

- **`kill -INT` does nothing to a job started with `&` from the Bash tool.** The tool's shell is not interactive, and POSIX shells start background jobs of a non-interactive shell with SIGINT and SIGQUIT ignored. The process runs to the end and the test silently proves nothing. Use `kill -TERM` (Go's default handler exits at once; deferred functions do not run).
- **Loopback is fast.** A 60 MB file came from the local `dev.sh` server in 0.33 s in all, process start included, so a kill must come within about 0.1 s. Measure the whole command with `time` first, then kill at a third of it.

## Solution

```bash
./fc --home b file get CHAT MSG out.bin > dl.log 2>&1 & P=$!
perl -e 'select(undef,undef,undef,0.1)'   # foreground sleep is blocked in the Bash tool
kill -TERM $P; wait $P
find b/files -name '*.part*' -exec ls -la {} \;   # what the interrupted run kept
```

## How to verify

`dl.log` must not end with the success line ("saved …"); if it does, the kill came too late or was ignored.

## Source

Checking resumed CLI downloads on the local stand, 2026-12-14: three `kill -INT` attempts at 0.06–0.15 s all "finished"; `kill -TERM` at 0.1 s kept 20 of 60 parts.
