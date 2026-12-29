# Tests that pass without testing anything

## Situation

A test reads `spec/test-vectors.json` (or any fixture) into structs and compares computed values with it. It passes, but would also pass if the fixture were empty or the fields were never filled.

## Essence

In Go, a struct field whose `json` tag does not match the fixture stays at its zero value, and comparing a zero value with a computed zero-length or skipped value can succeed. One case: a shared declaration `Name, Secret, Token, TokenHash string \`json:"token_hash"\`` gives the tag to every field in the list, so only one of them is filled. In JavaScript the same happens with a misspelt property: `undefined` flows through `for … of` over an empty list.

## Solution

- Give every field its own tag.
- Assert that the fixture loaded: count the vectors and fail on zero (`if len(v.Tokens) == 0 { t.Fatal("vectors not loaded") }`), and check that each expected value is non-empty before comparing.
- Break one expected value on purpose once and see the test fail.

## Any new test: break the code once

The same trap holds for every new test, not only vector tests: of the 28 PWA tests added on 2026-12-14, several first versions passed against broken code. Before committing a test, break the line it guards (in a scratchpad copy of the client, or in place and back with `git checkout <file>` / `git stash push <file>` and `git stash pop`), run only that test (`node --test --test-name-pattern="…" test/<file>.test.js`) and see it fail; then see it pass on the real code. A test that also passes on the broken code proves nothing.

"Passes on the broken code" can also mean "did not run". Server tests that need PostgreSQL skip without `FREESIA_TEST_DATABASE_URL`, and `go test` then still prints `ok`. Shell variables do not carry over from one Bash tool call to the next, so an `export` in an earlier call is gone. On 2026-12-14 a broken-code run printed `ok`, and the right conclusion ("this part of the test catches nothing") was wrong: the test had been skipped. Set the variable in the same command as `go test`, and look for `--- SKIP` (run with `-v`) before reading `ok` as a pass.

## A manual check needs a positive control too

"No warning in the output" proves nothing until the same command has shown the warning when it should. On 2026-12-22 an issue said that the console client was free of the web app's false look-alike warning after one `grep -c` that printed 0; the author asked whether that was certain. The real check: the same group, then a stranger under the contact's name (the warning appears), then other situations, with both clients opening one account. For the web app's side, `newClient(globalThis.WebSocket)` from `clients/freesia-pwa/test/helpers.js` plus `signIn(keyText)` opens a console account in Node without a browser. It also found two gaps nobody had looked for.

## Source

`server/internal/gateway/internal/proto/proto_test.go`, 2026-12-11: the token hash test passed with all fields empty until the tags were fixed.
