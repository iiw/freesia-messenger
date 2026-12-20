# Go's encoding/json takes `null` for a string or a slice without an error

## Situation

A Go reader must refuse, or skip, a value of the wrong type in a JSON file written by someone else (the shared history file of `docs/architecture.md` section 5.3, read by `clients/freesia-cli/internal/engine/history.go`). Does not apply to the client's own I-JSON parser (`internal/ijson`), which is strict.

## Essence

`json.Unmarshal([]byte("null"), &s)` with `s string`, `[]T`, `map`, a pointer or an interface returns `nil` and leaves the value as it was (the zero value for a fresh one). So `{"text": null}` reads like a message whose text is empty, and `{"messages": null}` like a file with no messages: the type check a reader relies on never fires. Numbers and bools refuse a string, but `null` passes for every type.

## Solution

Decode each member into `json.RawMessage` first and check its first byte before decoding it: `"` for a string, `[` for an array, `{` for an object, a digit for a number. `history.go` does this for every member it reads (`ParseHistory`).

## How to verify

`TestParseHistoryRefuses` in `clients/freesia-cli/internal/engine/history_test.go`: `"messages": null` must refuse the file, and a message with `"type": null` must be skipped. Run `go test ./internal/engine -run ParseHistory` in `clients/freesia-cli`.

## Source

Console client history import, 2026-12-13 (archives in both clients).
